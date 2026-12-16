import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";

// Company AI analytics: cold calls per salesperson and per team.
let h, owner, agent, team, cc;
let seq = 0;
async function employee(name, role = "agent") {
  const a = (
    await h.post("team/invite", { name, email: name.toLowerCase() + "@example.test", role })
  ).body;
  await h.post("team/activate", { token: a.token, password: "test-password-very-long-A1" }, 200);
  return (
    await h.db.query("SELECT user_id FROM platform.company_employee_accounts WHERE id=$1", [
      a.accountId,
    ])
  ).rows[0].user_id;
}
async function cold(ownerId, more = "") {
  return (
    await h.db.query(
      `INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id`,
      [owner.companyId, "C" + ++seq, "+1202666" + String(seq).padStart(4, "0"), ownerId, owner.id],
    )
  ).rows[0].id;
}
const act = (id, actor, kind, outcome = null, details = {}) =>
  h.db.query(
    "INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,outcome,details) VALUES($1,$2,$3,$4,$5,$6)",
    [owner.companyId, id, actor, kind, outcome, details],
  );

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  const leader = await employee("ColdLeader", "team_lead");
  agent = await employee("ColdAgent");
  team = (
    await h.post("team/groups", { name: "Cold Team", leadUserId: leader, memberUserIds: [agent] })
  ).body;
  cc = {
    untouched: await cold(agent),
    called: await cold(agent),
    callback: await cold(agent),
    pool: await cold(null),
    done: await cold(agent),
  };
  await h.db.query(
    "UPDATE tenant.cold_calls SET last_called_at=now(),outcome='answered' WHERE id=$1",
    [cc.called],
  );
  await h.db.query(
    "UPDATE tenant.cold_calls SET last_called_at=now(),outcome='callback',follow_up_at=now()-interval '1 hour' WHERE id=$1",
    [cc.callback],
  );
  await h.db.query("UPDATE tenant.cold_calls SET outcome='not_interested',last_called_at=now() WHERE id=$1", [cc.done]);
  await act(cc.untouched, leader, "assigned", null, { ownerId: agent, distribution: true });
  await act(cc.called, agent, "assigned", null, { ownerId: agent, pulled: true });
  await act(cc.called, agent, "call", "answered");
  await act(cc.callback, agent, "call", "callback");
  await act(cc.done, agent, "call", "not_interested");
  await act(cc.done, agent, "call", "no_answer");
  await act(cc.called, agent, "converted");
  await h.db.query(
    "INSERT INTO tenant.cold_call_pulls(company_id,user_id,leader_user_id,cold_call_ids) VALUES($1,$2,$3,$4)",
    [owner.companyId, agent, leader, [cc.called, cc.callback]],
  );
  await h.db.query(
    "INSERT INTO tenant.cold_call_settings(company_id,pull_enabled,version,updated_by) VALUES($1,true,1,$2) ON CONFLICT (company_id) DO UPDATE SET pull_enabled=true",
    [owner.companyId, owner.id],
  );
});
after(() => h?.close());

test("cold calls per salesperson: queue, worked on, received, pulled, calls and conversions", async () => {
  const s = (await h.get("company-ai-insights/snapshot?days=30")).body;
  const k = s.coldCalls;
  assert.equal(k.pullEnabled, true);
  const a = k.members.find((m) => m.id === agent);
  // The not-interested one has left the open queue.
  assert.equal(a.assigned, 3);
  assert.equal(a.untouched, 1);
  assert.equal(a.actioned, 2);
  assert.equal(a.actionRate, "66.7");
  assert.equal(a.callbacksDue, 1);
  assert.equal(a.received, 2);
  assert.equal(a.pulls, 1);
  assert.equal(a.pulled, 2);
  assert.equal(a.calls, 4);
  assert.equal(a.reached, 3);
  assert.equal(a.converted, 1);
  assert.equal(k.waiting, 1);
  assert.equal(k.open, 4);
  const t = k.teams.find((x) => x.id === team.id);
  assert.equal(t.assigned, 3);
  assert.equal(t.calls, 4);
  assert.equal(t.pulled, 2);
  const metric = (id) => s.metrics.find((m) => m.id === id)?.value;
  assert.equal(metric("cold.untouched"), "1");
  assert.equal(metric("period.cold_calls"), "4");
  assert.equal(metric("period.cold_pulled"), "2");
});
