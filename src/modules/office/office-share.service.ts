import { Injectable, NotFoundException } from "@nestjs/common";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { DatabaseService } from "../../infrastructure/database/database.service.js";
import { recordTenantEvent } from "../../infrastructure/outbox/domain-events.js";
import type { Principal } from "../../common/auth/access.js";
import { OfficeService } from "./office.service.js";
import { r2Storage } from "../../infrastructure/storage/r2.storage.js";

const UUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
/** "<company id>.<secret>": the company selects the tenant, the secret the property. */
const REFERENCE = new RegExp(`^(${UUID})\\.([A-Za-z0-9_-]{32})$`);
const MEDIA = new RegExp(`/api/v1/office/media/(${UUID})$`);

@Injectable()
export class OfficeShareService {
  constructor(
    private readonly db: DatabaseService,
    private readonly office: OfficeService,
  ) {}
  /** The property's public link, created on first use and stable afterwards. */
  async create(p: Principal, id: string) {
    await this.office.access(p, "units.read");
    return this.db.tenant(p.companyId!, async (c) => {
      const r = (
        await c.query(
          "SELECT share_token,status FROM tenant.office_properties WHERE company_id=$1 AND id=$2 FOR UPDATE",
          [p.companyId, id],
        )
      ).rows[0];
      if (!r) throw new NotFoundException();
      let token: string = r.share_token;
      if (!token) {
        token = randomBytes(24).toString("base64url");
        await c.query(
          "UPDATE tenant.office_properties SET share_token=$3 WHERE company_id=$1 AND id=$2",
          [p.companyId, id, token],
        );
        await recordTenantEvent(c, {
          companyId: p.companyId!,
          actorId: p.id,
          action: "office.property.shared",
          resourceType: "office",
          resourceId: id,
          after: {},
          payload: { id },
        });
      }
      return { path: `/api/v1/shared/properties/${p.companyId}.${token}` };
    });
  }
  /** What a link shows: the photos and description, while the property is offered. */
  async shared(reference: string) {
    const match = REFERENCE.exec(reference);
    if (!match) throw new NotFoundException();
    const [, companyId, token] = match;
    const open = await this.db.platform(
      async (c) =>
        (
          await c.query(
            "SELECT 1 FROM platform.companies WHERE id=$1 AND company_type='real_estate_office' AND status IN ('trial','active')",
            [companyId],
          )
        ).rowCount,
    );
    if (!open) throw new NotFoundException();
    return this.db.tenant(companyId!, async (c) => {
      const rows = (
        await c.query(
          "SELECT share_token,data FROM tenant.office_properties WHERE company_id=$1 AND share_token=$2 AND status IN ('available','booked')",
          [companyId, token],
        )
      ).rows;
      const r = rows[0];
      if (
        !r ||
        !timingSafeEqual(Buffer.from(r.share_token), Buffer.from(token!))
      )
        throw new NotFoundException();
      const photos = ((r.data.photos ?? []) as string[]).map((url) => ({
        url,
        mediaId: MEDIA.exec(url)?.[1] ?? null,
      }));
      return {
        companyId: companyId!,
        description: String(r.data.description ?? ""),
        photos,
      };
    });
  }
  /** An uploaded photo of the shared property; nothing else is reachable. */
  async photo(reference: string, mediaId: string) {
    const property = await this.shared(reference);
    if (!property.photos.some((x) => x.mediaId === mediaId))
      throw new NotFoundException();
    return this.db.tenant(property.companyId, async (c) => {
      const r = (
        await c.query(
          "SELECT mime,bytes,storage_key FROM tenant.office_media WHERE company_id=$1 AND id=$2 AND kind='photo'",
          [property.companyId, mediaId],
        )
      ).rows[0];
      if (!r) throw new NotFoundException();
      // Photos uploaded to file storage keep no bytes in the row.
      const bytes = r.storage_key
        ? await r2Storage.get(r.storage_key as string)
        : r.bytes && Buffer.from(r.bytes);
      if (!bytes) throw new NotFoundException();
      return { mime: r.mime as string, bytes };
    });
  }
}
