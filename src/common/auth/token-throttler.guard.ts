import { Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";
@Injectable()
export class TokenThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(
    req: Record<string, any>,
  ): Promise<string> {
    const principal = req.principal;
    return principal
      ? `account:${principal.pool}:${principal.companyId ?? "platform"}:${principal.id}`
      : `anonymous:${req.ip}`;
  }
}
