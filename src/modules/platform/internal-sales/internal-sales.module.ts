import { Module } from "@nestjs/common";
import { InternalSalesController } from "./internal-sales.controller.js";
import { InternalSalesService } from "./internal-sales.service.js";
import { SalesTasksService } from "./sales-tasks.service.js";
@Module({
  controllers: [InternalSalesController],
  providers: [InternalSalesService, SalesTasksService],
})
export class PlatformInternalSalesModule {}
