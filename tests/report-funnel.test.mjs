import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
let h, p;
let seq = 0;
const lead = async (status, source = "manual") => {
  const r = (
    await h.post("leads", {
      requestId: randomUUID(),
      name: "Funnel " + ++seq,
      phone: "+1202558" + String(seq).padStart(4, "0"),
      segment: "res",
      want: "Apartment",
      source,
    })
  ).body;
  if (status)
    await h.db.query(
      "UPDATE tenant.leads SET brokerage_status=$2 WHERE company_id=$1 AND id=$3",
      [p.companyId, status, r.id],
    );
  return r;
};
before(async () => {
  h = await tenantHarness();
  [p] = h.principals;
  p.company = { type: "brokerage" };
});
after(() => h?.close());
test("a brokerage report counts leads by lead status, and closed deals as won", async () => {
  await lead(null);
  await lead("hot_case", "referral");
  await lead("hot_case");
  await lead("closed_deal", "referral");
  const d = (await h.get("reports?period=month")).body;
  assert.equal(d.funnelKind, "status");
  const count = (k) => d.funnel.find((f) => f.key === k)?.count;
  assert.equal(d.funnel[0].key, "new_lead");
  assert.ok(!d.funnel.some((f) => f.key === "qualified"));
  assert.equal(count("hot_case"), 2);
  assert.equal(count("closed_deal"), 1);
  assert.equal(
    d.funnel.reduce((a, f) => a + f.count, 0),
    d.summary.leads,
  );
  const referral = d.sources.find((s) => s.key === "referral");
  assert.equal(referral.leads, 2);
  assert.equal(referral.won, 1);
});
test("an office report keeps its ordered stages", async () => {
  p.company = { type: "real_estate_office" };
  const d = (await h.get("reports?period=month")).body;
  assert.equal(d.funnelKind, "stage");
  assert.ok(d.funnel.some((f) => f.key === "qualified"));
  p.company = { type: "brokerage" };
});
