import {
  Body,
  Controller,
  ForbiddenException,
  Post,
  Req,
} from "@nestjs/common";
import { IsIn, IsOptional, IsString, Length } from "class-validator";
import { randomUUID } from "node:crypto";
import { RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";

class PushDevice {
  @IsString() @Length(20, 4096) token!: string;
  @IsIn(["ios", "android"]) platform!: "ios" | "android";
  @IsOptional() @IsIn(["en", "ar"]) lang?: "en" | "ar";
}
class PushDeviceRemove {
  @IsString() @Length(20, 4096) token!: string;
}

/** The phone's Firebase token, so pushes reach the signed-in person.
 * Mujez's own sales team (platform accounts) register here too. */
@RequireAccess(["company_admin", "company_user", "platform"])
@Controller("api/v1/me/push-devices")
export class PushDevicesController {
  constructor(private readonly db: DatabaseService) {}

  private company(r: AuthRequest) {
    if (!r.principal.companyId || r.principal.workspace)
      throw new ForbiddenException();
    return r.principal.companyId;
  }

  private sales(r: AuthRequest) {
    return r.principal.pool === "platform" && !r.principal.workspace;
  }

  @Post() async register(@Req() r: AuthRequest, @Body() b: PushDevice) {
    if (this.sales(r)) {
      await this.db.platform((c) =>
        c.query("SELECT platform.claim_sales_push_token($1,$2,$3,$4)", [r.principal.id, b.token, b.platform, b.lang ?? "en"]),
      );
      return { registered: true };
    }
    const company = this.company(r);
    await this.db.tenant(company, (c) =>
      c.query("SELECT platform.claim_push_token($1,$2,$3,$4,$5)", [
        company,
        r.principal.id,
        b.token,
        b.platform,
        b.lang ?? "en",
      ]),
    );
    return { registered: true };
  }

  /** On sign-out or when push is turned off in the app. */
  @Post("remove") async remove(
    @Req() r: AuthRequest,
    @Body() b: PushDeviceRemove,
  ) {
    if (this.sales(r)) {
      await this.db.platform((c) =>
        c.query("DELETE FROM platform.sales_push_devices WHERE user_id=$1 AND token=$2", [r.principal.id, b.token]),
      );
      return { removed: true };
    }
    const company = this.company(r);
    await this.db.tenant(company, (c) =>
      c.query(
        "DELETE FROM tenant.push_devices WHERE company_id=$1 AND user_id=$2 AND token=$3",
        [company, r.principal.id, b.token],
      ),
    );
    return { removed: true };
  }

  /** Sends a test push to the signed-in person's phones. */
  @Post("test") async test(@Req() r: AuthRequest) {
    if (this.sales(r))
      return this.db.platform(async (c) => {
        await c.query(
          "INSERT INTO platform.sales_notifications(user_id,kind,title,route) VALUES($1,'push.test','Push notifications are working on this phone','/admin/sales-leads')",
          [r.principal.id],
        );
        const n = (await c.query("SELECT count(*)::int AS n FROM platform.sales_push_devices WHERE user_id=$1", [r.principal.id])).rows[0].n as number;
        return { queued: true, devices: n };
      });
    const company = this.company(r);
    const devices = await this.db.tenant(company, async (c) => {
      await c.query(
        "INSERT INTO tenant.notifications(company_id,user_id,event_id,kind,required_permission,title,route) VALUES($1,$2,$3,'push.test','workspace.view','Push notifications are working on this phone','/company/dashboard')",
        [company, r.principal.id, randomUUID()],
      );
      return (
        await c.query(
          "SELECT count(*)::int AS n FROM tenant.push_devices WHERE company_id=$1 AND user_id=$2",
          [company, r.principal.id],
        )
      ).rows[0].n as number;
    });
    return { queued: true, devices };
  }
}
