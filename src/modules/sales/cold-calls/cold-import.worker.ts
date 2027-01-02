import "reflect-metadata";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../../../app.module.js";
import { SessionService } from "../../../common/auth/session.service.js";
import { ColdImportQueue } from "./cold-import-queue.service.js";

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule);
  const queue = app.get(ColdImportQueue);
  const sessions = app.get(SessionService);
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      stopping = true;
    });
  let nextCleanup = 0;
  try {
    while (!stopping) {
      try {
        if (Date.now() >= nextCleanup) {
          await queue.sweepExpired();
          nextCleanup = Date.now() + 60_000;
        }
        const worked = await queue.runOne(sessions);
        await writeFile("/tmp/mujez-cold-import-heartbeat", "ok");
        if (!worked && !stopping) await delay(2000);
      } catch (e) {
        console.error(
          JSON.stringify({
            event: "cold_import.worker_error",
            errorType: e instanceof Error ? e.name : "Unknown",
          }),
        );
        if (!stopping) await delay(5000);
      }
    }
  } finally {
    await app.close();
  }
}
void main();
