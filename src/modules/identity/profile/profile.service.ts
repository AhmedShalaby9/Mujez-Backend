import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import { verifyPassword } from "../../../common/auth/password.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";
import { r2Storage } from "../../../infrastructure/storage/r2.storage.js";
import { normalizePhone } from "../../sales/leads/sales.service.js";
import type { ProfileUpdate } from "./profile.dto.js";

export type AvatarFile = { buffer: Buffer; size: number };
export const AVATAR_MAX_BYTES = 20 * 1024 * 1024;

/** The image type from its first bytes (never trusts the declared type). */
function imageType(b: Buffer) {
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  return null;
}

/** Each staff member edits their own profile: name, login email (with their
 * password), phone, birth date, gender and photo. The company admin's
 * profile is not edited here. Name, email and phone stay in step across the
 * CRM user, the login account and the HR directory entry. */
@Injectable()
export class ProfileService {
  constructor(private readonly db: DatabaseService) {}

  private editable(p: Principal) {
    if (p.pool !== "company_user" || !p.companyId || p.workspace)
      throw new ForbiddenException(
        "The company admin's profile can't be edited here",
      );
  }

  private async row(c: PoolClient, p: Principal) {
    const r = (
      await c.query(
        `SELECT u.name,u.email,u.phone,u.birth_date::text AS "birthDate",u.gender,a.updated_at AS "avatarUpdatedAt",
                t.name AS team,coalesce(m.name,CASE WHEN t.lead_user_id<>u.id THEN tl.name END) AS "reportsTo",
                e.employee_code AS "employeeCode",coalesce(e.joining_date,(u.created_at AT TIME ZONE 'Africa/Cairo')::date)::text AS "joinedAt"
         FROM tenant.users u LEFT JOIN tenant.user_avatars a ON a.company_id=u.company_id AND a.user_id=u.id
         LEFT JOIN tenant.teams t ON t.company_id=u.company_id AND t.id=u.team_id
         LEFT JOIN tenant.users tl ON tl.company_id=t.company_id AND tl.id=t.lead_user_id AND tl.deleted_at IS NULL
         LEFT JOIN LATERAL (SELECT * FROM tenant.hr_employees x WHERE x.company_id=u.company_id AND x.user_id=u.id ORDER BY x.status='offboarded',x.created_at DESC LIMIT 1) e ON true
         LEFT JOIN tenant.hr_employees m ON m.company_id=e.company_id AND m.id=e.manager_id
         WHERE u.company_id=$1 AND u.id=$2 AND u.deleted_at IS NULL`,
        [p.companyId, p.id],
      )
    ).rows[0];
    if (!r) throw new NotFoundException("Profile not found");
    return {
      name: r.name as string,
      email: r.email as string,
      phone: (r.phone as string | null) || null,
      birthDate: (r.birthDate as string | null) ?? null,
      gender: (r.gender as string | null) ?? null,
      hasAvatar: !!r.avatarUpdatedAt,
      avatarUpdatedAt: r.avatarUpdatedAt
        ? new Date(r.avatarUpdatedAt).toISOString()
        : null,
      canEdit: p.pool === "company_user" && !p.workspace,
      // Work info, set by the company admin (read-only here).
      team: (r.team as string | null) ?? null,
      reportsTo: (r.reportsTo as string | null) ?? null,
      employeeCode: (r.employeeCode as string | null) ?? null,
      joinedAt: (r.joinedAt as string | null) ?? null,
    };
  }

  async read(p: Principal) {
    if (!p.companyId) throw new ForbiddenException();
    return this.db.tenant(p.companyId, (c) => this.row(c, p), true);
  }

  async update(p: Principal, b: ProfileUpdate) {
    this.editable(p);
    let phone: string | null = null;
    if (b.phone) {
      try {
        phone = normalizePhone(b.phone);
      } catch {
        throw new BadRequestException(
          "Use an Egyptian mobile (01…) or +country code and number",
        );
      }
    }
    if (b.birthDate) {
      const d = new Date(b.birthDate + "T00:00:00Z");
      if (
        Number.isNaN(d.getTime()) ||
        d.toISOString().slice(0, 10) !== b.birthDate ||
        b.birthDate < "1900-01-01" ||
        d.getTime() > Date.now()
      )
        throw new BadRequestException("Enter a valid birth date in the past");
    }
    const before = await this.read(p);
    const email = b.email ?? before.email;
    const emailChanged = email !== before.email;
    const changed = [
      b.name !== before.name && "name",
      emailChanged && "email",
      phone !== before.phone && "phone",
      (b.birthDate ?? null) !== before.birthDate && "birthDate",
      (b.gender ?? null) !== before.gender && "gender",
    ].filter(Boolean) as string[];
    if (!changed.length) return before;
    // 1) The login account: the password and a free email are checked first,
    // before anything changes.
    const accountId = await this.db.platform(async (pc) => {
      const account = (
        await pc.query(
          "SELECT a.id,p.password_hash FROM platform.company_employee_accounts a LEFT JOIN platform.company_employee_credentials p ON p.account_id=a.id WHERE a.company_id=$1 AND a.user_id=$2",
          [p.companyId, p.id],
        )
      ).rows[0];
      if (!account) throw new ForbiddenException();
      if (emailChanged) {
        if (!b.currentPassword)
          throw new BadRequestException(
            "Enter your current password to change your email",
          );
        if (
          !account.password_hash ||
          !(await verifyPassword(b.currentPassword, account.password_hash))
        )
          throw new BadRequestException("Current password is incorrect");
        if (
          (
            await pc.query(
              "SELECT 1 FROM platform.company_employee_accounts WHERE email=$1 AND id<>$2 UNION ALL SELECT 1 FROM platform.company_owner_accounts WHERE email=$1",
              [email, account.id],
            )
          ).rowCount
        )
          throw new ConflictException("This email is already used");
      }
      return account.id as string;
    });
    const values = (v: {
      name: string;
      email: string;
      phone: string | null;
      birthDate: string | null;
      gender: string | null;
    }) =>
      this.db.tenant(p.companyId!, async (c) => {
        try {
          await c.query(
            "UPDATE tenant.users SET name=$3,email=$4,phone=$5,birth_date=$6,gender=$7,updated_at=now(),updated_by=$2 WHERE company_id=$1 AND id=$2",
            [
              p.companyId,
              p.id,
              v.name,
              v.email,
              v.phone,
              v.birthDate,
              v.gender,
            ],
          );
        } catch (e: any) {
          if (e.code === "23505")
            throw new ConflictException("This email is already used");
          throw e;
        }
        await c.query(
          "UPDATE tenant.hr_employees SET name=$3,email=$4,phone=$5,version=version+1,updated_at=now() WHERE company_id=$1 AND user_id=$2",
          [p.companyId, p.id, v.name, v.email, v.phone ?? ""],
        );
      });
    // 2) The CRM user and its HR directory entry.
    await values({
      name: b.name,
      email,
      phone,
      birthDate: b.birthDate ?? null,
      gender: b.gender ?? null,
    });
    // 3) The login account; if it is refused (a race for the same email), the
    // CRM user and HR entry are put back as they were.
    try {
      await this.db.platform((pc) =>
        pc.query(
          "UPDATE platform.company_employee_accounts SET name=$2,email=$3 WHERE id=$1",
          [accountId, b.name, email],
        ),
      );
    } catch (e: any) {
      await values(before);
      if (e.code === "23505")
        throw new ConflictException("This email is already used");
      throw e;
    }
    return this.db.tenant(p.companyId!, async (c) => {
      await recordTenantEvent(c, {
        companyId: p.companyId!,
        actorId: p.id,
        action: "profile.updated",
        resourceType: "user",
        resourceId: p.id,
        after: { fields: changed },
        payload: { fields: changed },
      });
      return this.row(c, p);
    });
  }

  async setAvatar(p: Principal, file: AvatarFile | undefined) {
    this.editable(p);
    if (!file?.buffer?.length) throw new BadRequestException("Choose a photo");
    if (file.buffer.length > AVATAR_MAX_BYTES)
      throw new BadRequestException("Photos can be up to 20 MB");
    const mime = imageType(file.buffer);
    if (!mime) throw new BadRequestException("Use a JPEG, PNG or WebP photo");
    // A new key per photo, so caches never show the previous one.
    const key = r2Storage.enabled
      ? `companies/${p.companyId}/avatars/${p.id}/${randomUUID()}`
      : null;
    if (key) await r2Storage.put(key, file.buffer, mime);
    const old = await this.db.tenant(p.companyId!, async (c) => {
      const prev = (
        await c.query(
          "SELECT storage_key FROM tenant.user_avatars WHERE company_id=$1 AND user_id=$2 FOR UPDATE",
          [p.companyId, p.id],
        )
      ).rows[0];
      await c.query(
        `INSERT INTO tenant.user_avatars(company_id,user_id,mime_type,size_bytes,storage_key,content) VALUES($1,$2,$3,$4,$5,$6)
         ON CONFLICT (company_id,user_id) DO UPDATE SET mime_type=excluded.mime_type,size_bytes=excluded.size_bytes,storage_key=excluded.storage_key,content=excluded.content,updated_at=now()`,
        [
          p.companyId,
          p.id,
          mime,
          file.buffer.length,
          key,
          key ? null : file.buffer,
        ],
      );
      await recordTenantEvent(c, {
        companyId: p.companyId!,
        actorId: p.id,
        action: "profile.photo_updated",
        resourceType: "user",
        resourceId: p.id,
        after: { size: file.buffer.length },
        payload: {},
      });
      return prev?.storage_key as string | undefined;
    });
    if (old && old !== key) await r2Storage.delete(old).catch(() => undefined);
    return this.read(p);
  }

  async removeAvatar(p: Principal) {
    this.editable(p);
    const old = await this.db.tenant(p.companyId!, async (c) => {
      const r = (
        await c.query(
          "DELETE FROM tenant.user_avatars WHERE company_id=$1 AND user_id=$2 RETURNING storage_key",
          [p.companyId, p.id],
        )
      ).rows[0];
      if (r)
        await recordTenantEvent(c, {
          companyId: p.companyId!,
          actorId: p.id,
          action: "profile.photo_removed",
          resourceType: "user",
          resourceId: p.id,
          after: {},
          payload: {},
        });
      return r?.storage_key as string | undefined;
    });
    if (old) await r2Storage.delete(old).catch(() => undefined);
    return this.read(p);
  }

  /** A company member's photo (one's own, or a colleague's in lists). */
  async avatar(p: Principal, userId: string) {
    if (!p.companyId) throw new ForbiddenException();
    return this.db.tenant(p.companyId, async (c) => {
      const r = (
        await c.query(
          "SELECT mime_type,storage_key,content FROM tenant.user_avatars WHERE company_id=$1 AND user_id=$2",
          [p.companyId, userId],
        )
      ).rows[0];
      if (!r) throw new NotFoundException("No photo");
      const content = r.storage_key
        ? await r2Storage.get(r.storage_key)
        : r.content;
      if (!content) throw new NotFoundException("No photo");
      return { mime: r.mime_type as string, content: Buffer.from(content) };
    });
  }
}
