import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordPlatformEvent } from "../../../infrastructure/outbox/domain-events.js";
import { r2Storage } from "../../../infrastructure/storage/r2.storage.js";

export const LOGO_MAX_BYTES = 2 * 1024 * 1024;

/** The image type from its first bytes (never trusts the declared type). */
function imageType(b: Buffer) {
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP")
    return "image/webp";
  return null;
}

/** Each company's logo, set by Mujez admins. */
@Injectable()
export class CompanyLogoService {
  constructor(private readonly db: DatabaseService) {}

  private state(r: { logo_updated_at: Date | null }) {
    return {
      hasLogo: !!r.logo_updated_at,
      logoUpdatedAt: r.logo_updated_at ? new Date(r.logo_updated_at).toISOString() : null,
    };
  }

  async set(companyId: string, file: { buffer: Buffer } | undefined, actor: string) {
    if (!file?.buffer?.length) throw new BadRequestException("Choose a logo image");
    if (file.buffer.length > LOGO_MAX_BYTES) throw new BadRequestException("Logos can be up to 2 MB");
    const mime = imageType(file.buffer);
    if (!mime) throw new BadRequestException("Use a PNG, JPEG or WebP logo");
    const key = r2Storage.enabled ? `companies/${companyId}/logo/${randomUUID()}` : null;
    const exists = await this.db.platform(async (c) =>
      (await c.query("SELECT 1 FROM platform.companies WHERE id=$1", [companyId])).rowCount,
    );
    if (!exists) throw new NotFoundException("Company not found");
    if (key) await r2Storage.put(key, file.buffer, mime);
    const { old, row } = await this.db.platform(async (c) => {
      const prev = (
        await c.query("SELECT logo_key FROM platform.companies WHERE id=$1 FOR UPDATE", [companyId])
      ).rows[0];
      const row = (
        await c.query(
          "UPDATE platform.companies SET logo_mime=$2,logo_key=$3,logo_content=$4,logo_updated_at=now() WHERE id=$1 RETURNING logo_updated_at",
          [companyId, mime, key, key ? null : file.buffer],
        )
      ).rows[0];
      await recordPlatformEvent(c, {
        actorId: actor,
        action: "company.logo_updated",
        companyId,
        resourceType: "company",
        resourceId: companyId,
        after: { size: file.buffer.length, mime },
        payload: {},
      });
      return { old: prev?.logo_key as string | null, row };
    });
    if (old && old !== key) await r2Storage.delete(old).catch(() => undefined);
    return this.state(row);
  }

  async remove(companyId: string, actor: string) {
    const old = await this.db.platform(async (c) => {
      const prev = (
        await c.query("SELECT logo_key FROM platform.companies WHERE id=$1 FOR UPDATE", [companyId])
      ).rows[0];
      if (!prev) throw new NotFoundException("Company not found");
      await c.query(
        "UPDATE platform.companies SET logo_mime=NULL,logo_key=NULL,logo_content=NULL,logo_updated_at=NULL WHERE id=$1",
        [companyId],
      );
      await recordPlatformEvent(c, {
        actorId: actor,
        action: "company.logo_removed",
        companyId,
        resourceType: "company",
        resourceId: companyId,
        payload: {},
      });
      return prev.logo_key as string | null;
    });
    if (old) await r2Storage.delete(old).catch(() => undefined);
    return { hasLogo: false, logoUpdatedAt: null };
  }

  async get(companyId: string) {
    const r = await this.db.platform(async (c) =>
      (
        await c.query(
          "SELECT logo_mime,logo_key,logo_content FROM platform.companies WHERE id=$1 AND logo_mime IS NOT NULL",
          [companyId],
        )
      ).rows[0],
    );
    const bytes = r?.logo_key ? await r2Storage.get(r.logo_key) : r?.logo_content && Buffer.from(r.logo_content);
    if (!bytes) throw new NotFoundException();
    return { mime: r.logo_mime as string, bytes };
  }
}
