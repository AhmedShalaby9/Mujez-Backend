import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { z } from "zod";
import { Public, RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordPlatformEvent } from "../../../infrastructure/outbox/domain-events.js";

const platformSchema = z.enum(["ios", "android"]);
const updateSchema = z
  .object({
    minBuild: z.number().int().min(0).max(1_000_000),
    latestBuild: z.number().int().min(0).max(1_000_000),
    updateUrl: z
      .string()
      .trim()
      .max(500)
      .regex(/^https:\/\/\S+$/, "Use an https:// link")
      .nullable(),
    version: z.number().int().min(1),
  })
  .strict()
  .refine((b) => b.latestBuild >= b.minBuild, {
    message: "Latest build can't be lower than the minimum build",
    path: ["latestBuild"],
  });
const dto = (r: any) => ({
  platform: r.platform as "ios" | "android",
  minBuild: r.min_build as number,
  latestBuild: r.latest_build as number,
  updateUrl: (r.update_url as string | null) ?? null,
  version: r.version as number,
  updatedAt: r.updated_at,
});
const parse = <T>(schema: z.ZodType<T>, v: unknown): T => {
  const p = schema.safeParse(v);
  if (!p.success)
    throw new BadRequestException(
      p.error.issues.map(
        (i) => (i.path.length ? i.path.join(".") + ": " : "") + i.message,
      ),
    );
  return p.data;
};

@Injectable()
export class AppVersionsService {
  constructor(private readonly db: DatabaseService) {}
  list() {
    return this.db.platform(async (c) =>
      (
        await c.query("SELECT * FROM platform.app_versions ORDER BY platform")
      ).rows.map(dto),
    );
  }
  /** What a running app should do: carry on, offer an update, or stop. */
  check(platformRaw: unknown, buildRaw: unknown) {
    const platform = parse(platformSchema, platformRaw);
    const build = Number(buildRaw);
    if (!Number.isInteger(build) || build < 0)
      throw new BadRequestException("build must be a whole number");
    return this.db.platform(async (c) => {
      const r = (
        await c.query("SELECT * FROM platform.app_versions WHERE platform=$1", [
          platform,
        ])
      ).rows[0];
      const v = r ? dto(r) : { minBuild: 0, latestBuild: 0, updateUrl: null };
      const status =
        v.minBuild > 0 && build < v.minBuild
          ? "update_required"
          : v.latestBuild > 0 && build < v.latestBuild
            ? "update_available"
            : "ok";
      return {
        status,
        minBuild: v.minBuild,
        latestBuild: v.latestBuild,
        updateUrl: v.updateUrl,
      };
    });
  }
  update(platformRaw: unknown, input: unknown, actor: string) {
    const platform = parse(platformSchema, platformRaw);
    const b = parse(updateSchema, input);
    return this.db.platform(async (c) => {
      const before = (
        await c.query(
          "SELECT * FROM platform.app_versions WHERE platform=$1 FOR UPDATE",
          [platform],
        )
      ).rows[0];
      if (!before) throw new BadRequestException("Unknown platform");
      if (before.version !== b.version)
        throw new ConflictException("Versions changed. Refresh and try again.");
      const r = (
        await c.query(
          "UPDATE platform.app_versions SET min_build=$2,latest_build=$3,update_url=$4,version=version+1,updated_by=$5,updated_at=now() WHERE platform=$1 RETURNING *",
          [platform, b.minBuild, b.latestBuild, b.updateUrl, actor],
        )
      ).rows[0];
      await recordPlatformEvent(c, {
        actorId: actor,
        action: "app_version.updated",
        resourceType: "app_version",
        resourceId: r.id,
        before: dto(before),
        after: dto(r),
        payload: { platform },
      });
      return dto(r);
    });
  }
}

/** Asked by the mobile app on launch and resume; no login needed. */
@Public()
@Controller("api/v1/app")
export class AppVersionCheckController {
  constructor(private readonly s: AppVersionsService) {}
  @Get("version") check(
    @Query("platform") platform: string,
    @Query("build") build: string,
  ) {
    return this.s.check(platform, build);
  }
}

@Controller("admin/api/v1/app-versions")
@RequireAccess(["platform"], "features")
export class AppVersionsAdminController {
  constructor(private readonly s: AppVersionsService) {}
  @Get() list() {
    return this.s.list();
  }
  @Post(":platform/update") update(
    @Param("platform") platform: string,
    @Body() b: Record<string, unknown>,
    @Req() r: AuthRequest,
  ) {
    return this.s.update(platform, b, r.principal.id);
  }
}

@Module({
  providers: [AppVersionsService],
  controllers: [AppVersionCheckController, AppVersionsAdminController],
})
export class AppVersionsModule {}
