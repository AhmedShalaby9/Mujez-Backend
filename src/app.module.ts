import { PublicSiteModule } from "./modules/public-site/public-site.module.js";
import { AppVersionsModule } from "./modules/platform/app-versions/app-versions.module.js";
import { ApiQuotaService } from "./common/auth/api-quota.service.js";
import { NotificationsModule } from "./modules/identity/notifications/notifications.module.js";
import { OwnerWelcomeModule } from "./modules/identity/welcome/welcome.module.js";
import {
  CompanyAccessController,
  OwnerActivationController,
} from "./modules/identity/company-access/company-access.controller.js";
import { CompanyAccessService } from "./modules/identity/company-access/company-access.service.js";
import { Global, Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { ENV, parseEnvironment } from "./config/env.js";
import { DatabaseModule } from "./infrastructure/database/database.module.js";
import { CacheModule } from "./infrastructure/cache/cache.module.js";
import { AccessGuard } from "./common/auth/access.guard.js";
import { SessionService } from "./common/auth/session.service.js";
import { AuthController } from "./modules/identity/auth.controller.js";

import { TokenThrottlerGuard } from "./common/auth/token-throttler.guard.js";
import { HealthController } from "./modules/health/health.controller.js";
import {
  TenantMeController,
  PlatformMeController,
} from "./modules/identity/me.controller.js";
import { DOMAIN_MODULES } from "./domain-modules.js";
import { ProfileController } from "./modules/identity/profile/profile.controller.js";
import { ProfileService } from "./modules/identity/profile/profile.service.js";
@Global()
@Module({
  providers: [
    { provide: ENV, useFactory: () => parseEnvironment(process.env) },
  ],
  exports: [ENV],
})
class EnvironmentModule {}
@Module({
  imports: [
    NotificationsModule,
    PublicSiteModule,
    AppVersionsModule,
    EnvironmentModule,
    OwnerWelcomeModule,
    DatabaseModule,
    CacheModule,
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 120 }]),
    ...DOMAIN_MODULES,
  ],
  controllers: [
    AuthController,
    CompanyAccessController,
    OwnerActivationController,
    HealthController,
    TenantMeController,
    ProfileController,
    PlatformMeController,
  ],
  providers: [
    SessionService,
    ProfileService,
    ApiQuotaService,
    CompanyAccessService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: TokenThrottlerGuard },
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
})
export class AppModule {}
