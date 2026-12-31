import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { Principal } from "../../../common/auth/access.js";
import type { SessionService } from "../../../common/auth/session.service.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import type { ColdImport } from "./cold-calls.dto.js";
import { coldMappings, type ColdFile } from "./cold-calls-file.js";
import { ColdCallsService } from "./cold-calls.service.js";

const fields =
  'id,file_name AS "fileName",status,progress,result,error,created_at AS "createdAt"';

interface ClaimedImport {
  id: string;
  lease_id: string;
  company_id: string;
  actor_id: string;
  actor_pool: "company_admin" | "company_user";
  file_bytes: Buffer;
  file_name: string;
  import_input: ColdImport;
  attempts: number;
}

@Injectable()
export class ColdImportQueue {
  constructor(
    private readonly db: DatabaseService,
    private readonly coldCalls: ColdCallsService,
  ) {}

  async enqueue(p: Principal, file: ColdFile | undefined, input: ColdImport) {
    await this.coldCalls.uploadAccess(p);
    if (
      !file?.buffer?.length ||
      file.buffer.length > 5 * 1024 * 1024 ||
      !/\.(csv|xlsx)$/i.test(file.originalname)
    )
      throw new BadRequestException(
        "Upload an XLSX or UTF-8 CSV file up to 5 MB",
      );
    coldMappings(input);
    const requestHash = createHash("sha256")
      .update(
        JSON.stringify([
          file.originalname,
          Object.entries(input).sort(([a], [b]) => a.localeCompare(b)),
        ]),
      )
      .update(file.buffer)
      .digest("hex");
    return this.db.platform(async (c) => {
      await c.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 138993))",
        [p.companyId],
      );
      const previous = (
        await c.query(
          `SELECT ${fields},actor_id,request_hash FROM platform.cold_call_import_jobs WHERE company_id=$1 AND request_id=$2`,
          [p.companyId, input.requestId],
        )
      ).rows[0];
      if (previous) {
        const { actor_id, request_hash, ...job } = previous;
        if (actor_id !== p.id || request_hash !== requestHash)
          throw new ConflictException(
            "Request ID already used for another import",
          );
        return job;
      }
      const pending = (
        await c.query(
          "SELECT count(*)::int AS n FROM platform.cold_call_import_jobs WHERE company_id=$1 AND status IN ('queued','processing')",
          [p.companyId],
        )
      ).rows[0].n;
      if (pending >= 5)
        throw new ConflictException(
          "This company already has five imports waiting or processing",
        );
      return (
        await c.query(
          `INSERT INTO platform.cold_call_import_jobs(company_id,actor_id,actor_pool,request_id,request_hash,file_name,file_bytes,import_input)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${fields}`,
          [
            p.companyId,
            p.id,
            p.pool,
            input.requestId,
            requestHash,
            file.originalname.slice(0, 255),
            file.buffer,
            input,
          ],
        )
      ).rows[0];
    });
  }

  async list(p: Principal) {
    await this.coldCalls.uploadAccess(p);
    return this.db.platform(async (c) => ({
      items: (
        await c.query(
          `SELECT ${fields} FROM platform.cold_call_import_jobs
         WHERE company_id=$1 AND actor_id=$2 ORDER BY created_at DESC, id DESC LIMIT 10`,
          [p.companyId, p.id],
        )
      ).rows,
    }));
  }

  async sweepExpired() {
    await this.db.platform(async (c) => {
      await c.query(`UPDATE platform.cold_call_import_jobs
        SET status='failed',error='Import expired. Upload the file again.',file_bytes=NULL,
            lease_id=NULL,lease_until=NULL,finished_at=now()
        WHERE (status='queued' AND created_at < now()-interval '24 hours')
           OR (status='processing' AND attempts>=3 AND lease_until<=now())`);
      await c.query(
        "DELETE FROM platform.cold_call_import_jobs WHERE finished_at < now()-interval '7 days'",
      );
    });
  }

  private async principal(job: ClaimedImport, sessions: SessionService) {
    const owner = job.actor_pool === "company_admin";
    const from = owner
      ? "platform.company_owner_accounts a JOIN platform.company_owner_credentials p ON p.account_id=a.id AND NOT p.must_change_password"
      : "platform.company_employee_accounts a";
    const account = await this.db.platform(
      async (c) =>
        (
          await c.query(
            `SELECT a.company_id,a.user_id,co.company_type FROM ${from}
       JOIN platform.companies co ON co.id=a.company_id
       WHERE a.company_id=$1 AND a.user_id=$2 AND a.status='active'`,
            [job.company_id, job.actor_id],
          )
        ).rows[0],
    );
    if (!account)
      throw new ForbiddenException("The importer no longer has access");
    const profile = owner
      ? await sessions.ownerProfile(account)
      : await sessions.employeeProfile(account);
    return { ...profile, company: { type: account.company_type } };
  }

  async runOne(sessions: SessionService) {
    const job = await this.db.platform(
      async (c) =>
        (
          await c.query<ClaimedImport>(
            `WITH next AS (
        SELECT id FROM platform.cold_call_import_jobs
        WHERE available_at<=now() AND attempts<3 AND (
          status='queued' OR (status='processing' AND lease_until<=now())
        ) ORDER BY available_at,created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE platform.cold_call_import_jobs j SET status='processing',progress=10,
        attempts=j.attempts+1,lease_id=$1,lease_until=now()+interval '5 minutes'
      FROM next WHERE j.id=next.id RETURNING j.*`,
            [randomUUID()],
          )
        ).rows[0],
    );
    if (!job) return false;
    let result: unknown = null;
    let error: string | null = null;
    let retry = false;
    try {
      const p = await this.principal(job, sessions);
      result = await this.coldCalls.import(
        p,
        {
          buffer: Buffer.from(job.file_bytes),
          originalname: job.file_name,
          size: job.file_bytes.length,
        },
        job.import_input,
        async (progress) => {
          const changed = await this.db.platform((c) =>
            c.query(
              `UPDATE platform.cold_call_import_jobs SET progress=$3,lease_until=now()+interval '5 minutes'
           WHERE id=$1 AND lease_id=$2 AND status='processing'`,
              [job.id, job.lease_id, progress],
            ),
          );
          if (!changed.rowCount) throw new Error("Import lease lost");
        },
      );
    } catch (e) {
      const rejected = e instanceof HttpException && e.getStatus() < 500;
      if (!rejected) {
        console.error(JSON.stringify({
          event: "cold_import.attempt_failed",
          jobId: job.id,
          attempt: job.attempts,
          errorType: e instanceof Error ? e.name : "Unknown",
        }));
      }
      retry = !rejected && job.attempts < 3;
      error =
        rejected && e.message !== "Forbidden"
          ? e.message
          : rejected
            ? "The importer no longer has access"
            : "Import failed. Upload the file again.";
    }
    await this.db.platform((c) =>
      c.query(
        `UPDATE platform.cold_call_import_jobs SET status=$3,progress=$4,result=$5,error=$6,
         file_bytes=CASE WHEN $7 THEN file_bytes ELSE NULL END,
         finished_at=CASE WHEN $7 THEN NULL ELSE now() END,
         available_at=now()+interval '15 seconds',lease_id=NULL,lease_until=NULL
       WHERE id=$1 AND lease_id=$2`,
        [
          job.id,
          job.lease_id,
          retry ? "queued" : error ? "failed" : "completed",
          retry ? 0 : 100,
          result,
          retry ? null : error,
          retry,
        ],
      ),
    );
    return true;
  }
}
