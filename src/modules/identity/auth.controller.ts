import { StrongPassword } from "../../common/validation/strong-password.js";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  ForbiddenException,
  Req,
  Res,
} from "@nestjs/common";
import {
  IsBoolean,
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from "class-validator";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import { Public, RequireAccess } from "../../common/auth/access.js";
import {
  sessionCookie,
  workspaceCookie,
  type AuthRequest,
} from "../../common/auth/access.guard.js";
import { SessionService } from "../../common/auth/session.service.js";
import { WorkspaceService } from "../platform/workspace/workspace.service.js";
import { ENV, type Environment } from "../../config/env.js";
import { DatabaseService } from "../../infrastructure/database/database.service.js";
import { hashPassword } from "../../common/auth/password.js";
import { createHash, randomInt } from "node:crypto";
import { mailTransport } from "./welcome/delivery.js";
class ChangeOwnerPasswordDto {
  @IsString() @MinLength(1) @MaxLength(256) declare currentPassword: string;
  @IsString() @StrongPassword() declare newPassword: string;
}
class LoginDto {
  @IsEmail() @MaxLength(254) declare email: string;
  @IsString() @MinLength(1) @MaxLength(256) declare password: string;
  @IsOptional() @IsBoolean() declare remember?: boolean;
}
class ForgotPasswordDto {
  @IsEmail() @MaxLength(254) declare email: string;
}
class CompletePasswordResetDto {
  @IsEmail() @MaxLength(254) declare email: string;
  @IsString() @MinLength(6) @MaxLength(6) declare otp: string;
  @IsString() @StrongPassword() declare newPassword: string;
}
@Controller(["admin/api/v1/auth", "api/v1/auth"])
export class AuthController {
  constructor(
    private readonly sessions: SessionService,
    private readonly workspace: WorkspaceService,
    private readonly db: DatabaseService,
    @Inject(ENV) private readonly env: Environment,
  ) {}
  private get name() {
    return this.env.NODE_ENV === "production"
      ? "__Host-mujez_session"
      : "mujez_session";
  }
  @Public()
  @Post("forgot-password")
  @HttpCode(200)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  async forgotPassword(@Body() body: ForgotPasswordDto) {
    const email = body.email.trim().toLowerCase();
    const otp = String(randomInt(100000, 1000000));
    const digest = createHash("sha256").update(otp).digest("hex");
    const found = await this.db.platform(async (c) => {
      const result = await c.query(
        `SELECT email FROM (
          SELECT u.email FROM platform.users u WHERE u.email=$1 AND u.status='active'
          UNION ALL SELECT a.email FROM platform.company_owner_accounts a JOIN platform.companies co ON co.id=a.company_id WHERE a.email=$1 AND a.status='active' AND co.status IN ('pending','trial','active')
          UNION ALL SELECT a.email FROM platform.company_employee_accounts a JOIN platform.companies co ON co.id=a.company_id WHERE a.email=$1 AND a.status='active' AND co.status IN ('pending','trial','active')
        ) accounts LIMIT 1`, [email]);
      await c.query("UPDATE platform.password_reset_otps SET used_at=now() WHERE email=$1 AND used_at IS NULL", [email]);
      if (!result.rowCount) return false;
      await c.query("INSERT INTO platform.password_reset_otps(email,digest,expires_at) VALUES($1,$2,now()+interval '10 minutes')", [email, digest]);
      return true;
    });
    if (found && this.env.MAIL_ENABLED && this.env.SMTP_HOST && this.env.SMTP_USER) {
      try {
        const transport = mailTransport(this.env);
        await transport.sendMail({
          from: { name: "Mujez", address: "info@mujez.net" },
          to: email,
          subject: "Your Mujez password reset code | كود إعادة تعيين كلمة المرور",
          text: `Your Mujez verification code is ${otp}. It expires in 10 minutes.\n\nإذا لم تطلب إعادة تعيين كلمة المرور، تجاهل هذه الرسالة.`,
          html: `<div style="font:16px Arial,sans-serif"><h2>Mujez password reset</h2><p>Your verification code is:</p><p style="font-size:30px;font-weight:bold;letter-spacing:8px">${otp}</p><p>This code expires in 10 minutes.</p></div>`,
        });
        transport.close();
      } catch {}
    }
    return { status: "otp_sent" };
  }
  @Public()
  @Post("forgot-password/complete")
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async completePasswordReset(@Body() body: CompletePasswordResetDto) {
    const email = body.email.trim().toLowerCase();
    const digest = createHash("sha256").update(body.otp).digest("hex");
    const passwordHash = await hashPassword(body.newPassword);
    const completed = await this.db.platform(async (c) => {
      const reset = (await c.query("SELECT id, attempts FROM platform.password_reset_otps WHERE email=$1 AND digest=$2 AND used_at IS NULL AND expires_at>now() ORDER BY created_at DESC LIMIT 1 FOR UPDATE", [email, digest])).rows[0];
      if (!reset) {
        await c.query("UPDATE platform.password_reset_otps SET attempts=attempts+1 WHERE email=$1 AND used_at IS NULL AND expires_at>now()", [email]);
        return false;
      }
      if (reset.attempts >= 5) return false;
      const platform = (await c.query("SELECT u.id FROM platform.users u JOIN platform.credentials p ON p.user_id=u.id WHERE u.email=$1 AND u.status='active' FOR UPDATE", [email])).rows[0];
      const owner = (await c.query("SELECT a.id FROM platform.company_owner_accounts a JOIN platform.companies co ON co.id=a.company_id JOIN platform.company_owner_credentials p ON p.account_id=a.id WHERE a.email=$1 AND a.status='active' AND co.status IN ('pending','trial','active') FOR UPDATE", [email])).rows[0];
      const employee = (await c.query("SELECT a.id FROM platform.company_employee_accounts a JOIN platform.companies co ON co.id=a.company_id JOIN platform.company_employee_credentials p ON p.account_id=a.id WHERE a.email=$1 AND a.status='active' AND co.status IN ('pending','trial','active') FOR UPDATE", [email])).rows[0];
      if (!platform && !owner && !employee) return false;
      if (platform) { await c.query("UPDATE platform.credentials SET password_hash=$2 WHERE user_id=$1", [platform.id, passwordHash]); await c.query("DELETE FROM platform.sessions WHERE user_id=$1", [platform.id]); }
      if (owner) { await c.query("UPDATE platform.company_owner_credentials SET password_hash=$2,must_change_password=false,temporary_expires_at=NULL WHERE account_id=$1", [owner.id, passwordHash]); await c.query("DELETE FROM platform.company_owner_sessions WHERE account_id=$1", [owner.id]); }
      if (employee) { await c.query("UPDATE platform.company_employee_credentials SET password_hash=$2,must_change_password=false,temporary_expires_at=NULL WHERE account_id=$1", [employee.id, passwordHash]); await c.query("DELETE FROM platform.company_employee_sessions WHERE account_id=$1", [employee.id]); }
      await c.query("UPDATE platform.password_reset_otps SET used_at=now() WHERE id=$1", [reset.id]);
      return true;
    });
    if (!completed) throw new ForbiddenException("Invalid or expired verification code");
    return { status: "password_reset" };
  }
  private get workspaceName() {
    return this.env.NODE_ENV === "production"
      ? "__Host-mujez_workspace"
      : "mujez_workspace";
  }
  @Public()
  @Post("login")
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async login(
    @Body() body: LoginDto,
    @Req() req: AuthRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = await (
      req.path.startsWith("/admin/")
        ? this.sessions.login.bind(this.sessions)
        : this.sessions.loginAny.bind(this.sessions)
    )(
      body.email,
      body.password,
      body.remember ?? false,
      sessionCookie(req),
      req.ip,
    );
    res.cookie(this.name, session.token, {
      httpOnly: true,
      secure: this.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      ...(body.remember ? { maxAge: session.seconds * 1000 } : {}),
    });
    return { status: "authenticated" };
  }
  @RequireAccess(["platform", "company_admin", "company_user"])
  @Get("session")
  async session(@Req() req: AuthRequest) {
    if (req.path.startsWith("/admin/") && req.principal.pool !== "platform")
      throw new ForbiddenException();
    const { subject, ...user } = req.principal;
    // The job title HR gave the person (Employees screen), shown in place of
    // the role name when set.
    let jobTitle: string | null = null;
    if (
      user.companyId &&
      !user.workspace &&
      (user.pool === "company_admin" || user.pool === "company_user")
    )
      jobTitle = await this.db.tenant(user.companyId, async (c) => {
        const r = (
          await c.query(
            "SELECT nullif(btrim(job_title),'') AS job_title FROM tenant.hr_employees WHERE company_id=$1 AND user_id=$2 ORDER BY (status<>'offboarded') DESC,updated_at DESC LIMIT 1",
            [user.companyId, user.id],
          )
        ).rows[0];
        return (r?.job_title as string | undefined) ?? null;
      });
    return { ...user, jobTitle };
  }
  @RequireAccess(["company_admin", "company_user"])
  @Post("change-password")
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async changePassword(
    @Body() body: ChangeOwnerPasswordDto,
    @Req() req: AuthRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (req.path.startsWith("/admin/")) throw new ForbiddenException();
    const employee = req.principal.pool === "company_user";
    await (
      employee
        ? this.sessions.changeEmployeePassword.bind(this.sessions)
        : this.sessions.changeOwnerPassword.bind(this.sessions)
    )(req.principal, body.currentPassword, body.newPassword);
    const next = await (
      employee
        ? this.sessions.loginEmployee.bind(this.sessions)
        : this.sessions.loginOwner.bind(this.sessions)
    )(req.principal.email, body.newPassword, false, req.ip ?? "unknown");
    res.cookie(this.name, next.token, {
      httpOnly: true,
      secure: this.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
    });
    return { status: "password_changed" };
  }
  @Public() @Post("logout") @HttpCode(200) async logout(
    @Req() req: AuthRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = sessionCookie(req);
    if (token && !token.startsWith("c_")) {
      try {
        const principal = await this.sessions.resolve(token);
        if (principal.pool === "platform")
          await this.workspace.endAllFor(principal.id);
      } catch {}
    }
    await this.sessions.logout(token);
    res.clearCookie(this.name, {
      httpOnly: true,
      secure: this.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
    });
    res.clearCookie(this.workspaceName, {
      httpOnly: true,
      secure: this.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
    });
    return { status: "signed_out" };
  }
}
