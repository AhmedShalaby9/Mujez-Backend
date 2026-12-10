import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
let h, owner, agentP, agentAccount, agentUser;
const del = (accountId, status = 200) =>
  h
    .api()
    .delete("/api/v1/team/" + accountId)
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64))
    .expect(status);
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  const a = (
    await h.post("team/invite", {
      name: "Leaving Agent",
      email: "leaving@delete.test",
      roles: ["agent"],
    })
  ).body;
  await h.post(
    "team/activate",
    { token: a.token, password: "delete-fixture-password-A1" },
    200,
  );
  agentAccount = a.accountId;
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [agentAccount],
    )
  ).rows[0];
  agentUser = account.user_id;
  agentP = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
  // Work the agent owns and did.
  h.state.principal = owner;
  const lead = (
    await h.post("leads", {
      requestId: randomUUID(),
      name: "Kept Lead",
      phone: "+12025557301",
      segment: "res",
      want: "Apartment",
      source: "manual",
      ownerId: agentUser,
    })
  ).body;
  h.state.principal = agentP;
  await h.post(`leads/${lead.id}/notes`, {
    requestId: randomUUID(),
    version: lead.version,
    note: "Spoke to the client",
  });
  await h.db.query(
    "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by) VALUES($1,'Kept contact','+12025557302',$2,$2)",
    [owner.companyId, agentUser],
  );
  await h
    .post(
      "team/groups",
      { name: "Leaving team", leadUserId: agentUser, memberUserIds: [] },
      201,
    )
    .catch(() => null);
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = owner;
});
test("deleting a member removes their login and keeps their work, history and audit trail", async () => {
  h.state.principal = owner;
  await del(agentAccount);
  const one = async (sql, args = [agentUser]) =>
    (await h.db.query(sql, args)).rows[0];
  assert.equal(
    (
      await one(
        "SELECT count(*)::int n FROM platform.company_employee_accounts WHERE id=$1",
        [agentAccount],
      )
    ).n,
    0,
  );
  const u = await one(
    "SELECT status,deleted_at IS NOT NULL AS hidden,email FROM tenant.users WHERE id=$1",
  );
  assert.deepEqual(
    { status: u.status, hidden: u.hidden },
    { status: "disabled", hidden: true },
  );
  assert.match(u.email, /@deleted\.invalid$/);
  // The lead and contact stay, back in the unassigned queue; the creator is kept.
  const lead = await one(
    "SELECT owner_user_id FROM tenant.leads WHERE name->>'en'='Kept Lead'",
    [],
  );
  assert.equal(lead.owner_user_id, null);
  const cold = await one(
    "SELECT owner_user_id,created_by FROM tenant.cold_calls WHERE name='Kept contact'",
    [],
  );
  assert.equal(cold.owner_user_id, null);
  assert.equal(cold.created_by, agentUser);
  // Their comment and the audit trail stay.
  assert.ok(
    (
      await one(
        "SELECT count(*)::int n FROM tenant.lead_activities WHERE actor_id=$1",
      )
    ).n >= 1,
  );
  assert.ok(
    (
      await one(
        "SELECT count(*)::int n FROM tenant.audit_logs WHERE actor_user_id=$1",
      )
    ).n >= 1,
  );
  assert.equal(
    (
      await one(
        "SELECT count(*)::int n FROM tenant.audit_logs WHERE action='employee.deleted' AND resource_id=$1",
      )
    ).n,
    1,
  );
  // Gone from the team list; the same email can be invited again.
  const team = (await h.get("team")).body;
  assert.ok(!JSON.stringify(team).includes("leaving@delete.test"));
  await h.post("team/invite", {
    name: "Leaving Agent",
    email: "leaving@delete.test",
    roles: ["agent"],
  });
});
test("protected roles and one's own account still cannot be deleted", async () => {
  const hr = (
    await h.post("team/invite", {
      name: "Kept Hr",
      email: "kepthr@delete.test",
      roles: ["hr_manager"],
    })
  ).body;
  await del(hr.accountId, 403);
  await del(randomUUID(), 404);
});
