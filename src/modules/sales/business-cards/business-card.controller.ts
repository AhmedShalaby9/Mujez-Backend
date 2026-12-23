import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { Public, RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { BusinessCardService, type PublicCard } from "./business-card.service.js";
import { CompanyLogoService, LOGO_MAX_BYTES } from "./company-logo.service.js";
import { BusinessCardChoice, CardRequestForm } from "./business-card.dto.js";
import { cardPage, goneCardPage, vcard } from "./business-card.page.js";

/** The address the page was reached at, for absolute links and previews. */
const baseOf = (req: Request) => {
  const host = String(req.headers.host ?? "");
  return (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? "http://" : "https://") + host;
};
const arabic = (req: Request) =>
  /^ar\b/i.test(String(req.headers["accept-language"] ?? "").trim());
const PAGE_CSP =
  "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** The signed-in employee's own card. */
@ApiTags("business-cards")
@Controller("api/v1")
export class BusinessCardController {
  constructor(private readonly s: BusinessCardService) {}
  @RequireAccess(["company_admin", "company_user"])
  @Get("me/business-card")
  mine(@Req() r: AuthRequest) {
    return this.s.mine(r.principal);
  }
  @RequireAccess(["company_admin", "company_user"])
  @Post("me/business-card")
  @HttpCode(200)
  choose(@Req() r: AuthRequest, @Body() b: BusinessCardChoice) {
    return this.s.choose(r.principal, b);
  }
  /** A scanned card's details, for "Add as a lead". */
  @RequireAccess(["company_admin", "company_user"], "leads.read")
  @Get("business-cards/:slug")
  async scanned(@Param("slug") slug: string) {
    const c = await this.s.card(slug);
    return {
      slug: c.slug,
      name: c.name,
      title: c.title,
      company: c.company,
      phone: c.phone,
      email: c.email,
      hasPhoto: c.hasPhoto,
      path: "/c/" + c.slug,
    };
  }
}

/** The public card page at /c/<slug>, no sign-in. */
@Public()
@Controller("c")
export class BusinessCardPublicController {
  constructor(private readonly s: BusinessCardService) {}

  private async find(slug: string) {
    return this.s.card(slug).catch((e) => {
      if (e instanceof NotFoundException) return null;
      throw e;
    });
  }
  private html(res: Response, status: number, body: string) {
    res.status(status);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Security-Policy", PAGE_CSP);
    res.send(body);
  }

  @Get(":slug")
  @ApiOperation({ summary: "Public business card page" })
  async page(@Param("slug") slug: string, @Req() req: Request, @Res() res: Response) {
    const card = await this.find(slug);
    if (!card) return this.html(res, 404, goneCardPage(arabic(req)));
    await this.s.record(card, "view");
    this.html(res, 200, cardPage(card, baseOf(req), arabic(req), { sent: req.query.sent === "1" }));
  }

  @Get(":slug/contact.vcf")
  async contact(@Param("slug") slug: string, @Req() req: Request, @Res() res: Response) {
    const card = await this.find(slug);
    if (!card) throw new NotFoundException();
    await this.s.record(card, "save");
    res.setHeader("Content-Type", "text/vcard; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${card.slug}.vcf"`);
    res.send(vcard(card, baseOf(req)));
  }

  @Get(":slug/whatsapp")
  async whatsapp(@Param("slug") slug: string, @Res() res: Response) {
    const card = await this.find(slug);
    if (!card?.whatsapp) throw new NotFoundException();
    await this.s.record(card, "whatsapp");
    res.redirect(302, "https://wa.me/" + card.whatsapp.replace(/\D/g, ""));
  }

  @Get(":slug/call")
  async call(@Param("slug") slug: string, @Res() res: Response) {
    const card = await this.find(slug);
    if (!card?.phone) throw new NotFoundException();
    await this.s.record(card, "call");
    res.redirect(302, "tel:" + card.phone);
  }

  private file(res: Response, f: { mime: string; bytes: Buffer }) {
    res.setHeader("Content-Type", f.mime);
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "public, max-age=300");
    return new StreamableFile(f.bytes);
  }
  @Get(":slug/photo")
  async photo(@Param("slug") slug: string, @Res({ passthrough: true }) res: Response) {
    const card: PublicCard = await this.s.card(slug);
    if (!card.hasPhoto) throw new NotFoundException();
    return this.file(res, await this.s.photo(card));
  }
  @Get(":slug/logo")
  async logo(@Param("slug") slug: string, @Res({ passthrough: true }) res: Response) {
    const card = await this.s.card(slug);
    return this.file(res, await this.s.logo(card.companyId));
  }

  @Post(":slug/request")
  @Throttle({ default: { limit: 5, ttl: 3600000 } })
  async request(
    @Param("slug") slug: string,
    @Body() b: CardRequestForm,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const card = await this.find(slug);
    const ar = arabic(req);
    if (!card) return this.html(res, 404, goneCardPage(ar));
    const back = `${baseOf(req)}/c/${card.slug}?sent=1`;
    // Bots fill the hidden field; answer as if it worked.
    if (b.website?.trim()) return res.redirect(303, back);
    try {
      await this.s.request(card, {
        name: b.name ?? "",
        phone: b.phone ?? "",
        interest: b.interest ?? "",
      });
    } catch (e) {
      if (!(e instanceof BadRequestException)) throw e;
      const msg = String((e.getResponse() as { message?: string }).message ?? e.message);
      return this.html(res, 400, cardPage(card, baseOf(req), ar, { error: msg }));
    }
    res.redirect(303, back);
  }
}

/** Mujez admins set each company's logo, shown on its business cards. */
@ApiTags("admin")
@Controller("admin/api/v1/companies")
export class CompanyLogoController {
  constructor(private readonly s: CompanyLogoService) {}
  @RequireAccess(["platform"], "co.create")
  @Post(":id/logo")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: LOGO_MAX_BYTES, files: 1, fields: 0 } }))
  set(
    @Param("id", ParseUUIDPipe) id: string,
    @UploadedFile() f: { buffer: Buffer } | undefined,
    @Req() r: AuthRequest,
  ) {
    return this.s.set(id, f, r.principal.id);
  }
  @RequireAccess(["platform"], "co.create")
  @Post(":id/logo/remove")
  @HttpCode(200)
  remove(@Param("id", ParseUUIDPipe) id: string, @Req() r: AuthRequest) {
    return this.s.remove(id, r.principal.id);
  }
  @RequireAccess(["platform"], "co.view")
  @Get(":id/logo")
  async get(@Param("id", ParseUUIDPipe) id: string, @Res({ passthrough: true }) res: Response) {
    const f = await this.s.get(id);
    res.setHeader("Content-Type", f.mime);
    res.setHeader("Cross-Origin-Resource-Policy", "same-site");
    return new StreamableFile(f.bytes);
  }
}
