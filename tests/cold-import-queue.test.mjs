import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SessionService } from "../dist/common/auth/session.service.js";
import { ColdImportQueue } from "../dist/modules/sales/cold-calls/cold-import-queue.service.js";
import { tenantHarness } from "./tenant-harness.mjs";

test("the API queues imports, isolates their results, and the worker safely replays expired claims", async () => {
  const h = await tenantHarness();
  try {
    const [owner, other] = h.principals;
    const account = (
      await h.db.query(
        "INSERT INTO platform.company_owner_accounts(company_id,user_id,name,email,status) VALUES($1,$2,$3,$4,'active') RETURNING id",
        [owner.companyId, owner.id, owner.name, owner.email],
      )
    ).rows[0];
    await h.db.query(
      "INSERT INTO platform.company_owner_credentials(account_id,password_hash) VALUES($1,'fixture')",
      [account.id],
    );
    const requestId = randomUUID();
    const csv = Buffer.from(
      "name,phone\nQueue Fixture,+12025550191\nDuplicate,+12025550191\nRejected,invalid\n",
    );
    const upload = (file, status = 202) =>
      h
        .api()
        .post("/api/v1/cold-calls/import-jobs")
        .set("Origin", h.origin)
        .set("Cookie", "__Host-mujez_session=" + "a".repeat(64))
        .field("requestId", requestId)
        .field("nameColumn", "1")
        .field("phoneColumn", "2")
        .field("unassigned", "true")
        .attach("file", file, {
          filename: "queue.csv",
          contentType: "text/csv",
        })
        .expect(status);
    const queued = (await upload(csv)).body;
    assert.equal(queued.status, "queued");
    assert.equal((await upload(csv)).body.id, queued.id);
    await upload(
      Buffer.concat([csv, Buffer.from("Another,+12025550192\n")]),
      409,
    );
    assert.equal((await h.get("cold-calls")).body.total, 0);
    h.state.principal = other;
    assert.deepEqual((await h.get("cold-calls/import-jobs")).body.items, []);
    h.state.principal = owner;

    const worker = h.app.get(ColdImportQueue);
    const sessions = new SessionService(h.database, { consume: async () => true });
    assert.equal(await worker.runOne(sessions), true);
    const finished = (await h.get("cold-calls/import-jobs")).body.items[0];
    assert.equal(finished.status, "completed");
    assert.equal(finished.progress, 100);
    assert.equal(finished.result.imported, 1);
    assert.equal(finished.result.duplicates, 1);
    assert.equal(finished.result.rejected, 1);
    assert.equal(
      (
        await h.db.query(
          "SELECT file_bytes FROM platform.cold_call_import_jobs WHERE id=$1",
          [queued.id],
        )
      ).rows[0].file_bytes,
      null,
    );

    // Simulate the worker committing contacts before it could record the result.
    await h.db.query(
      "UPDATE platform.cold_call_import_jobs SET status='processing',file_bytes=$2,lease_until=now()-interval '1 second',available_at=now() WHERE id=$1",
      [queued.id, csv],
    );
    assert.equal(await worker.runOne(sessions), true);
    assert.deepEqual(
      (await h.get("cold-calls/import-jobs")).body.items[0].result,
      finished.result,
    );
    assert.equal((await h.get("cold-calls")).body.total, 1);
  } finally {
    await h.close();
  }
});
