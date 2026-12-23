import { test } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";

test("authenticated accounts have independent request limits on the same IP", async () => {
  const h = await tenantHarness();
  try {
    const session = () => h.get("auth/session");
    for (let i = 0; i < 120; i++) await session();
    await h.get("auth/session", 429);

    h.state.principal = h.principals[1];
    const other = await session();
    assert.equal(other.body.id, h.principals[1].id);
  } finally {
    await h.close();
  }
});
