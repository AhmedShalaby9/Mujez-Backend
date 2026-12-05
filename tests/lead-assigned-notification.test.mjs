import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
let h, owner, agentA, agentB;
async function employee(name, role = "agent") {
  const inv = (
    await h.post("team/invite", {
      name,
      email: name.toLowerCase().replace(/\s+/g, "-") + "@example.test",
      role,
    })
  ).body;
  await h.post(
    "team/activate",
    { token: inv.token, password: "lead-notify-fixture-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [inv.accountId],
    )
  ).rows[0];
  return new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
}
const notes = async (userId) =>
  (
    await h.db.query(
      "SELECT kind,title,route FROM tenant.notifications WHERE user_id=$1 AND kind='lead.assigned' ORDER BY created_at,id",
      [userId],
    )
  ).rows;
const lead = (name, phone, ownerId) =>
  h.post("leads", {
    requestId: randomUUID(),
    name,
    phone,
    want: "Apartment",
    source: "manual",
    ...(ownerId ? { ownerId } : {}),
  });
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  agentA = await employee("Notify Agent A");
  agentB = await employee("Notify Agent B");
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = owner;
});
test("the assigned person is notified with the lead name, who assigned it and a link that opens the lead", async () => {
  const l = (await lead("Ahmed Samir", "+201011223344", agentA.id)).body;
  const a = await notes(agentA.id);
  assert.equal(a.length, 1);
  assert.match(a[0].title, /^New lead assigned to you: Ahmed Samir · by /);
  assert.equal(a[0].route, "/company/leads?leadId=" + l.id);
  assert.equal((await notes(agentB.id)).length, 0);
  // Reassigning notifies the new owner only.
  const fresh = (await h.get("leads/" + l.id)).body;
  await h.post("leads/bulk/assign", {
    requestId: randomUUID(),
    items: [{ id: l.id, version: fresh.version }],
    ownerId: agentB.id,
  });
  assert.equal((await notes(agentA.id)).length, 1);
  const b = await notes(agentB.id);
  assert.equal(b.length, 1);
  assert.match(b[0].title, /Ahmed Samir/);
  // Unassigning or keeping the same owner sends nothing new.
  const again = (await h.get("leads/" + l.id)).body;
  await h.post("leads/bulk/assign", {
    requestId: randomUUID(),
    items: [{ id: l.id, version: again.version }],
    ownerId: agentB.id,
  });
  assert.equal((await notes(agentB.id)).length, 1);
});
test("nobody is notified for a lead they create for themselves, and unassigned leads notify no one", async () => {
  h.state.principal = agentA;
  const before = (await notes(agentA.id)).length;
  await lead("Self Lead", "+201011223355", agentA.id);
  assert.equal((await notes(agentA.id)).length, before);
  h.state.principal = owner;
  const total = async () =>
    (
      await h.db.query(
        "SELECT count(*)::int n FROM tenant.notifications WHERE kind='lead.assigned'",
      )
    ).rows[0].n;
  const n = await total();
  await lead("Nobody's Lead", "+201011223366");
  assert.equal(await total(), n);
});
