import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";

// Reports · Daily activity: what each agent and team did on a Cairo day.
let h, owner, leader, agent, outsider, team, leaderAccount, agentAccount;
let seq = 0;
async function employee(name, role = "agent") {
  const a = (
    await h.post("team/invite", { name, email: name.toLowerCase() + "@example.test", role })
  ).body;
  await h.post("team/activate", { token: a.token, password: "test-password-very-long-A1" }, 200);
  return (
    await h.db.query("SELECT * FROM platform.company_employee_accounts WHERE id=$1", [a.accountId])
  ).rows[0];
}
const profile = (a) =>
  new SessionService(h.database, { consume: async () => true }).employeeProfile(a);
async function cold(ownerId) {
  return (
    await h.db.query(
      "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id",
      [owner.companyId, "C" + ++seq, "+1202777" + String(seq).padStart(4, "0"), ownerId, owner.id],
    )
  ).rows[0].id;
}
async function lead(ownerId, assignedDaysAgo = 0) {
  return (
    await h.db.query(
      `INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,assigned_at)
       VALUES($1,$2,'{"en":"L","ar":"L"}',$3,'res','{"en":"Apt","ar":""}','manual',$4,now()-make_interval(days=>$5::int)) RETURNING id`,
      [owner.companyId, "L-DR" + ++seq, "+1202888" + String(seq).padStart(4, "0"), ownerId, assignedDaysAgo],
    )
  ).rows[0].id;
}
const coldAct = (id, actor, kind, outcome = null, when = "now()", details = {}) =>
  h.db.query(
    `INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,outcome,details,created_at) VALUES($1,$2,$3,$4,$5,$6,${when})`,
    [owner.companyId, id, actor, kind, outcome, details],
  );
const leadAct = (id, actor, kind, when = "now()") =>
  h.db.query(
    `INSERT INTO tenant.lead_activities(company_id,lead_id,actor_id,kind,created_at) VALUES($1,$2,$3,$4,${when})`,
    [owner.companyId, id, actor, kind],
  );
const day = (shift = 0) =>
  h.db
    .query("SELECT ((now() AT TIME ZONE 'Africa/Cairo')::date+$1::int)::text AS d", [shift])
    .then((r) => r.rows[0].d);

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  leaderAccount = await employee("DailyLeader", "team_lead");
  agentAccount = await employee("DailyAgent");
  const outsideAccount = await employee("DailyOutside");
  leader = leaderAccount.user_id;
  agent = agentAccount.user_id;
  outsider = outsideAccount.user_id;
  team = (
    await h.post("team/groups", { name: "Daily Team", leadUserId: leader, memberUserIds: [agent] })
  ).body;

  // Cold calls: one untouched, one called today, one with an overdue callback.
  const untouched = await cold(agent);
  const called = await cold(agent);
  const callback = await cold(agent);
  await h.db.query("UPDATE tenant.cold_calls SET last_called_at=now(),outcome='answered' WHERE id=$1", [called]);
  await h.db.query(
    "UPDATE tenant.cold_calls SET last_called_at=now()-interval '2 days',outcome='callback',follow_up_at=now()-interval '1 hour' WHERE id=$1",
    [callback],
  );
  await coldAct(untouched, leader, "assigned", null, "now()", { ownerId: agent });
  await coldAct(called, agent, "call", "answered");
  await coldAct(called, agent, "note");
  await coldAct(callback, agent, "call", "interested", "now()-interval '1 day'");
  await h.db.query(
    "INSERT INTO tenant.cold_call_pulls(company_id,user_id,leader_user_id,cold_call_ids) VALUES($1,$2,$3,$4)",
    [owner.companyId, agent, leader, [untouched, called]],
  );
  // Leads: one untouched since assignment, one worked today, one with an overdue follow-up task.
  await lead(agent);
  const worked = await lead(agent, 3);
  await leadAct(worked, agent, "lead.call_logged");
  await leadAct(worked, agent, "lead.updated"); // not an action
  await h.db.query(
    `INSERT INTO tenant.tasks(company_id,public_id,title,lead_id,assignee_id,due_date,priority,status,created_by)
     VALUES($1,'T-DR1','{"en":"Call back","ar":"اتصال"}',$2,$3,(now() AT TIME ZONE 'Africa/Cairo')::date-1,'med','open',$3)`,
    [owner.companyId, worked, agent],
  );
  // Someone outside the team, active today.
  const theirs = await cold(outsider);
  await coldAct(theirs, outsider, "call", "no_answer");
});
after(() => h?.close());

test("each agent: pulls, received, held / worked / untouched, actioned today, calls and last action", async () => {
  h.state.principal = owner;
  const r = (await h.get("reports/daily")).body;
  assert.equal(r.today, true);
  assert.equal(r.scope, "company");
  const a = r.agents.find((x) => x.id === agent);
  assert.equal(a.pulls, 1);
  assert.equal(a.pulled, 2);
  assert.equal(a.coldReceived, 1);
  assert.equal(a.coldHeld, 3);
  assert.equal(a.coldUntouched, 1);
  assert.equal(a.coldWorked, 2);
  assert.equal(a.coldActioned, 1);
  assert.equal(a.coldActions, 2);
  assert.equal(a.calls, 1);
  assert.equal(a.reached, 1);
  assert.equal(a.interested, 0); // that call was yesterday
  assert.equal(a.leadsHeld, 2);
  assert.equal(a.leadsUntouched, 1);
  assert.equal(a.leadsWorked, 1);
  assert.equal(a.leadsActioned, 1);
  assert.equal(a.leadActions, 1);
  assert.equal(a.leadsReceived, 1);
  assert.equal(a.overdueFollowUps, 2); // the lead task and the cold-call callback
  assert.equal(a.totalActions, 3);
  assert.ok(a.lastActionAt);
  assert.equal(r.hours.length, 24);
  assert.ok(r.hours.reduce((n, x) => n + x.actions, 0) >= 4);
  const t = r.teams.find((x) => x.id === team.id);
  assert.equal(t.totalActions, a.totalActions + (r.agents.find((x) => x.id === leader)?.totalActions ?? 0));
  assert.ok(r.agents.some((x) => x.id === outsider));
});

test("a past day counts that day's work; held and untouched stay as of now; no future dates", async () => {
  h.state.principal = owner;
  const y = (await h.get("reports/daily?date=" + (await day(-1)))).body;
  const a = y.agents.find((x) => x.id === agent);
  assert.equal(y.today, false);
  assert.equal(a.calls, 1);
  assert.equal(a.interested, 1);
  assert.equal(a.pulls, 0);
  assert.equal(a.coldHeld, 3);
  await h.get("reports/daily?date=" + (await day(1)), 400);
  await h.get("reports/daily?date=yesterday", 400);
});

test("filters by team and agent", async () => {
  h.state.principal = owner;
  const byTeam = (await h.get("reports/daily?teamId=" + team.id)).body;
  assert.ok(byTeam.agents.every((x) => x.teamId === team.id));
  assert.equal(byTeam.teams.length, 1);
  const one = (await h.get("reports/daily?agentId=" + agent)).body;
  assert.deepEqual(one.agents.map((x) => x.id), [agent]);
});

test("a Team Leader sees only their own team; an agent can't open it", async () => {
  h.state.principal = await profile(leaderAccount);
  const r = (await h.get("reports/daily")).body;
  assert.equal(r.scope, "team");
  assert.equal(r.teamId, team.id);
  assert.equal(r.agents.some((x) => x.id === outsider), false);
  assert.deepEqual(r.filters.teams, []);
  // Asking for another team still gives their own.
  const other = (await h.get("reports/daily?teamId=" + "00000000-0000-4000-8000-000000000000")).body;
  assert.equal(other.teamId, team.id);
  h.state.principal = await profile(agentAccount);
  await h.get("reports/daily", 403);
  h.state.principal = owner;
});
