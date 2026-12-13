import {
  Module,
  Controller,
  Get,
  Post,
  Req,
  Param,
  Query,
  Body,
  ParseUUIDPipe,
  Res,
  NotFoundException,
} from "@nestjs/common";
import type { Response } from "express";
import { Public, RequireAccess } from "../../../common/auth/access.js";
import {
  catalogSharePage,
  catalogUnavailablePage,
} from "./catalog-share.page.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { CatalogService } from "./catalog.service.js";
@Controller("api/v1/catalog")
@RequireAccess(["platform", "company_admin", "company_user"])
export class CatalogController {
  constructor(private readonly s: CatalogService) {}
  @Get(":kind") list(
    @Req() r: AuthRequest,
    @Param("kind") k: string,
    @Query() q: Record<string, string>,
  ) {
    return this.s.list(r.principal, k, q);
  }
  @Get(":kind/:id") detail(
    @Req() r: AuthRequest,
    @Param("kind") k: string,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    return this.s.detail(r.principal, k, id);
  }
  @Post(":kind") @RequireAccess(["platform"], "co.create") create(
    @Req() r: AuthRequest,
    @Param("kind") k: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.s.save(r.principal, k, b);
  }
  @Post(":kind/:id/update") @RequireAccess(["platform"], "co.create") update(
    @Req() r: AuthRequest,
    @Param("kind") k: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.s.save(r.principal, k, b, id);
  }
  @Post(":kind/:id/archive") @RequireAccess(["platform"], "co.create") archive(
    @Req() r: AuthRequest,
    @Param("kind") k: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.s.archive(r.principal, k, id, b);
  }
  /** A public link to send a client (WhatsApp). */
  @Post(":kind/:id/share") share(
    @Req() r: AuthRequest,
    @Param("kind") k: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.s.share(r.principal, k, id, b).then((x) => ({
      ...x,
      url: `${origin(r)}/api/v1/shared/catalog/${x.token}`,
    }));
  }
  @Post(":kind/:id/preference") preference(
    @Req() r: AuthRequest,
    @Param("kind") k: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.s.preference(r.principal, k, id, b);
  }
}
/** The page a client opens from a share link. No login. */
@Public()
@Controller("api/v1/shared/catalog")
export class CatalogShareController {
  constructor(private readonly s: CatalogService) {}
  @Get(":token") async page(
    @Param("token") token: string,
    @Res() res: Response,
  ) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; img-src https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    try {
      const view = await this.s.shared(token);
      res.send(
        catalogSharePage(
          view,
          `${origin(res.req)}/api/v1/shared/catalog/${token}`,
        ),
      );
    } catch (e) {
      if (!(e instanceof NotFoundException)) throw e;
      res.status(404).send(catalogUnavailablePage());
    }
  }
}
/** Absolute address for links and previews. */
function origin(r: { headers: Record<string, unknown> }) {
  const host = String(r.headers.host ?? "");
  return (
    (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? "http://" : "https://") +
    host
  );
}
@Module({
  providers: [CatalogService],
  controllers: [CatalogController, CatalogShareController],
  exports: [CatalogService],
})
export class CatalogModule {}
