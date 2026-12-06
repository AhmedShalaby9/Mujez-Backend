import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
let h, owner;
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
});
after(() => h?.close());
test("unassigned=true lists only leads without an owner (the owner's assignment queue)", async () => {
  const make = (name, phone, ownerId) =>
    h.post("leads", {
      requestId: randomUUID(),
      name,
      phone,
      want: "Apartment",
      source: "manual",
      ...(ownerId ? { ownerId } : {}),
    });
  const free = (await make("Queue Lead", "+201011220001")).body;
  const mine = (await make("Owned Lead", "+201011220002", owner.id)).body;
  // New leads default to their creator; unassign one to put it in the queue.
  await h.post("leads/bulk/assign", {
    requestId: randomUUID(),
    items: [{ id: free.id, version: free.version }],
    ownerId: null,
  });
  const ids = (await h.get("leads?unassigned=true&limit=100")).body.items.map(
    (l) => l.id,
  );
  assert.ok(ids.includes(free.id));
  assert.ok(!ids.includes(mine.id));
  await h.get("leads?unassigned=yes", 400);
});
