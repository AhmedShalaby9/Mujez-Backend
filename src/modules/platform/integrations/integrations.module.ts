import { Module } from "@nestjs/common";
import { IntegrationsController, IntegrationsService, MetaWebhookController } from "./integrations.js";
import { SalesLeadsModule } from "../../sales/leads/leads.module.js";
@Module({
  imports: [SalesLeadsModule],
  controllers: [IntegrationsController, MetaWebhookController],
  providers: [IntegrationsService],
})
export class PlatformIntegrationsModule {}
