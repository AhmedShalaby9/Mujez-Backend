import { WorkspaceToolsController } from "./workspace-tools.controller.js";
import { Module } from "@nestjs/common";
import { PushDevicesController } from "./push-devices.controller.js";
import {
  NotificationsController,
  NotificationPreferencesController,
} from "./notifications.controller.js";
@Module({
  controllers: [
    WorkspaceToolsController,
    NotificationsController,
    NotificationPreferencesController,
    PushDevicesController,
  ],
})
export class NotificationsModule {}
