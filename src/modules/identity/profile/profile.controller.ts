import {
  Body,
  Controller,
  Get,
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
import { ApiBody, ApiConsumes, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { ProfileUpdate } from "./profile.dto.js";
import {
  AVATAR_MAX_BYTES,
  ProfileService,
  type AvatarFile,
} from "./profile.service.js";

function image(res: Response, a: { mime: string; content: Buffer }) {
  res.setHeader("Content-Type", a.mime);
  res.setHeader("Cache-Control", "private, max-age=300");
  return new StreamableFile(a.content);
}

@ApiTags("Tenant identity")
@RequireAccess(["company_admin", "company_user"])
@Controller("api/v1")
export class ProfileController {
  constructor(private readonly s: ProfileService) {}

  @Get("me/profile") read(@Req() r: AuthRequest) {
    return this.s.read(r.principal);
  }

  @Post("me/profile") update(@Req() r: AuthRequest, @Body() b: ProfileUpdate) {
    return this.s.update(r.principal, b);
  }

  @ApiConsumes("multipart/form-data")
  @ApiBody({
    schema: {
      type: "object",
      required: ["file"],
      properties: { file: { type: "string", format: "binary" } },
    },
  })
  @Post("me/profile/photo")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: AVATAR_MAX_BYTES, files: 1, fields: 0 },
    }),
  )
  photo(@Req() r: AuthRequest, @UploadedFile() f: AvatarFile) {
    return this.s.setAvatar(r.principal, f);
  }

  @Post("me/profile/photo/remove") removePhoto(@Req() r: AuthRequest) {
    return this.s.removeAvatar(r.principal);
  }

  @Get("me/profile/photo") async myPhoto(
    @Req() r: AuthRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return image(res, await this.s.avatar(r.principal, r.principal.id));
  }

  @Get("users/:id/photo") async photoOf(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return image(res, await this.s.avatar(r.principal, id));
  }
}
