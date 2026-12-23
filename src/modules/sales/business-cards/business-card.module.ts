import { Module } from "@nestjs/common";
import {
  BusinessCardController,
  BusinessCardPublicController,
  CompanyLogoController,
} from "./business-card.controller.js";
import { BusinessCardService } from "./business-card.service.js";
import { CompanyLogoService } from "./company-logo.service.js";

@Module({
  controllers: [BusinessCardController, BusinessCardPublicController, CompanyLogoController],
  providers: [BusinessCardService, CompanyLogoService],
})
export class BusinessCardModule {}
