import "reflect-metadata";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { parseEnvironment } from "../../../config/env.js";
import { FcmClient } from "../../../infrastructure/push/fcm.client.js";
import { queueCallbacksDue, queueSalesReminders, queueSalesTaskReminders, runPushSweep, runSalesPushSweep } from "./push-sweep.js";

/** Sends push notifications every few seconds and queues due cold-call
 * callbacks every minute. */
async function main() {
  const env = parseEnvironment(process.env);
  const db = new DatabaseService(env);
  const fcm = await FcmClient.fromFile(env.FIREBASE_SERVICE_ACCOUNT_FILE);
  console.log(
    JSON.stringify({
      event: fcm ? "push.enabled" : "push.disabled",
      project: fcm?.projectId ?? null,
    }),
  );
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"])
    process.on(sig, () => {
      stopping = true;
    });
  let lastCallbacks = 0;
  try {
    await db.ready();
    while (!stopping) {
      try {
        if (Date.now() - lastCallbacks > 60_000) {
          lastCallbacks = Date.now();
          const queued = (await queueCallbacksDue(db)) + (await queueSalesReminders(db)) + (await queueSalesTaskReminders(db));
          if (queued)
            console.log(
              JSON.stringify({ event: "push.callbacks_queued", queued }),
            );
        }
        const r = await runPushSweep(db, fcm, () => stopping);
        if (r.sent || r.removed)
          console.log(JSON.stringify({ event: "push.sent", ...r }));
        const sales = await runSalesPushSweep(db, fcm);
        if (sales.sent || sales.removed)
          console.log(JSON.stringify({ event: "push.sales_sent", ...sales }));
        await writeFile("/tmp/mujez-push-heartbeat", "ok");
      } catch (e) {
        console.error(
          JSON.stringify({
            event: "push.sweep_failed",
            errorType: e instanceof Error ? e.name : "Unknown",
          }),
        );
      }
      if (!stopping) await delay(5000);
    }
  } finally {
    await db.onApplicationShutdown();
  }
}
void main();
