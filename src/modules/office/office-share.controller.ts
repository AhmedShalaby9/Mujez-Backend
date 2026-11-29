import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Res,
  StreamableFile,
} from "@nestjs/common";
import { ApiOperation } from "@nestjs/swagger";
import type { Response } from "express";
import { Public } from "../../common/auth/access.js";
import { OfficeShareService } from "./office-share.service.js";
import { sharePage, unavailablePage } from "./office-share.page.js";

@Public()
@Controller("api/v1/shared/properties")
export class OfficeShareController {
  constructor(private readonly s: OfficeShareService) {}
  @Get(":reference")
  @ApiOperation({
    summary: "Public page with a property's photos and description",
  })
  async page(@Param("reference") reference: string, @Res() res: Response) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; img-src 'self' https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    try {
      const property = await this.s.shared(reference);
      // Link previews need an absolute address.
      const host = String(res.req.headers.host ?? "");
      const origin =
        (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
          ? "http://"
          : "https://") + host;
      const photos = property.photos.map((photo) =>
        photo.mediaId
          ? `${origin}/api/v1/shared/properties/${reference}/photos/${photo.mediaId}`
          : photo.url,
      );
      res.send(sharePage(photos, property.description));
    } catch (e) {
      if (!(e instanceof NotFoundException)) throw e;
      res.status(404).send(unavailablePage());
    }
  }
  @Get(":reference/photos/:id")
  async photo(
    @Param("reference") reference: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.s.photo(reference, id);
    res.setHeader("Content-Type", file.mime);
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    return new StreamableFile(file.bytes);
  }
}
