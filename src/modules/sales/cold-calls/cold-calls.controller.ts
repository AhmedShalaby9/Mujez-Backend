import {
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiProduces,
} from "@nestjs/swagger";
import {
  Controller,
  Get,
  Post,
  HttpCode,
  Req,
  Body,
  Query,
  Param,
  ParseUUIDPipe,
  UploadedFile,
  UseInterceptors,
  Res,
  StreamableFile,
  DefaultValuePipe,
  ParseIntPipe,
  BadRequestException,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Response } from "express";
import { RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { ColdCallsService } from "./cold-calls.service.js";
import { ColdImportQueue } from "./cold-import-queue.service.js";
import { coldTemplate, type ColdFile } from "./cold-calls-file.js";
import {
  ColdQuery,
  ColdImport,
  ColdPreview,
  ColdPipelineStatus,
  ColdSettings,
  ColdVersionless,
  ColdCallLog,
  ColdNote,
  ColdFollowUp,
  ColdAssignment,
  ColdDistribution,
  ColdRevoke,
} from "./cold-calls.dto.js";
@Controller("api/v1/cold-calls")
@RequireAccess(["company_admin", "company_user"], "leads.read")
export class ColdCallsController {
  constructor(
    private readonly s: ColdCallsService,
    private readonly imports: ColdImportQueue,
  ) {}
  @Get("import-jobs")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  importJobs(@Req() r: AuthRequest) {
    return this.imports.list(r.principal);
  }
  @Post("import-jobs")
  @HttpCode(202)
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 9, fieldSize: 4000 },
    }),
  )
  queueImport(
    @Req() r: AuthRequest,
    @UploadedFile() file: ColdFile,
    @Body() input: ColdImport,
  ) {
    return this.imports.enqueue(r.principal, file, input);
  }
  @Get() list(@Req() r: AuthRequest, @Query() q: ColdQuery) {
    return this.s.list(r.principal, q);
  }
  @Get("options") options(@Req() r: AuthRequest) {
    return this.s.options(r.principal);
  }
  @Get("pull") pullStatus(@Req() r: AuthRequest) {
    return this.s.pullStatus(r.principal);
  }
  @Post("pull")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  pull(@Req() r: AuthRequest, @Body() b: ColdVersionless) {
    return this.s.pull(r.principal, b);
  }
  @Post("settings")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  settings(@Req() r: AuthRequest, @Body() b: ColdSettings) {
    return this.s.saveSettings(r.principal, b);
  }
  @Get(":id/history") history(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number,
  ) {
    if (page < 1 || page > 100000) throw new BadRequestException();
    return this.s.detail(r.principal, id, page);
  }
  @Post(":id/calls")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  call(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: ColdCallLog,
  ) {
    return this.s.logCall(r.principal, id, b);
  }
  @Post(":id/notes")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  note(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: ColdNote,
  ) {
    return this.s.note(r.principal, id, b);
  }
  @Post(":id/follow-up")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  followUp(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: ColdFollowUp,
  ) {
    return this.s.followUp(r.principal, id, b);
  }
  @Post("assign")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  assign(@Req() r: AuthRequest, @Body() b: ColdAssignment) {
    return this.s.assign(r.principal, b);
  }
  @Post("distribute")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  distribute(@Req() r: AuthRequest, @Body() b: ColdDistribution) {
    return this.s.distribute(r.principal, b);
  }
  @Post("revoke")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  revoke(@Req() r: AuthRequest, @Body() b: ColdRevoke) {
    return this.s.revoke(r.principal, b);
  }
  @ApiProduces(
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  )
  @ApiOkResponse({ schema: { type: "string", format: "binary" } })
  @Get("template")
  async template(
    @Req() r: AuthRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.s.uploadAccess(r.principal);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="cold-calls-template.xlsx"',
    );
    res.setHeader("Cache-Control", "no-store");
    return new StreamableFile(await coldTemplate());
  }
  @ApiConsumes("multipart/form-data")
  @ApiBody({
    schema: {
      type: "object",
      required: ["file"],
      properties: { file: { type: "string", format: "binary" } },
    },
  })
  @Post("columns")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 },
    }),
  )
  columns(@Req() r: AuthRequest, @UploadedFile() f: ColdFile) {
    return this.s.columns(r.principal, f);
  }
  @ApiConsumes("multipart/form-data")
  @ApiBody({
    schema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", format: "binary" },
        ownerId: { type: "string", format: "uuid" },
        nameColumn: { type: "integer", minimum: 1 },
        phoneColumn: { type: "integer", minimum: 1 },
        projectColumn: { type: "integer", minimum: 1 },
        sheets: {
          type: "string",
          description:
            'JSON: [{"sheet":1,"nameColumn":1,"phoneColumn":2,"projectColumn":3}]',
        },
      },
    },
  })
  @Post("preview")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: {
        fileSize: 5 * 1024 * 1024,
        files: 1,
        fields: 7,
        // The sheets JSON: up to 50 sheets with their columns.
        fieldSize: 4000,
      },
    }),
  )
  preview(
    @Req() r: AuthRequest,
    @UploadedFile() f: ColdFile,
    @Body() b: ColdPreview,
  ) {
    return this.s.preview(r.principal, f, b);
  }
  @ApiConsumes("multipart/form-data")
  @ApiBody({
    schema: {
      type: "object",
      required: ["file", "requestId"],
      properties: {
        file: { type: "string", format: "binary" },
        ownerId: { type: "string", format: "uuid" },
        requestId: { type: "string", format: "uuid" },
        nameColumn: { type: "integer", minimum: 1 },
        phoneColumn: { type: "integer", minimum: 1 },
        projectColumn: { type: "integer", minimum: 1 },
        sheets: {
          type: "string",
          description:
            'JSON: [{"sheet":1,"nameColumn":1,"phoneColumn":2,"projectColumn":3}]',
        },
      },
    },
  })
  @Post("import")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: {
        fileSize: 5 * 1024 * 1024,
        files: 1,
        fields: 9,
        // The sheets JSON (up to 50 sheets); 120 characters of Arabic source
        // take up to 480 bytes.
        fieldSize: 4000,
      },
    }),
  )
  import(
    @Req() r: AuthRequest,
    @UploadedFile() f: ColdFile,
    @Body() b: ColdImport,
  ) {
    return this.s.import(r.principal, f, b);
  }
  @Post(":id/pipeline-status")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  pipelineStatus(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: ColdPipelineStatus,
  ) {
    return this.s.pipelineStatus(r.principal, id, b);
  }
}
