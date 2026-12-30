import { Module } from "@nestjs/common";
import { InternalSalesController } from "./internal-sales.controller.js";
import { InternalSalesService } from "./internal-sales.service.js";
@Module({
  controllers: [InternalSalesController],
  providers: [InternalSalesService],
})
export class PlatformInternalSalesModule {}
