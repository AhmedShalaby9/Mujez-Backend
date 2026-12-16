import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";

// Reports · Sales & pipeline, Cold calls and Team performance (a brokerage).
let h, owner, leader, agent, outsider, team, leaderAccount, developer, project;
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
async function lead(ownerId, status = "new_lead", more = {}) {
  return (
    await h.db.query(
      `INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status,assigned_at,created_at)
       VALUES($1,$2,'{"en":"Lead","ar":"Lead"}',$3,$4,'{"en":"Apt","ar":""}','manual',$5,$6,now()-make_interval(days=>$7::int),now()-make_interval(days=>$7::int)) RETURNING id`,
      [
        owner.companyId,
        "L-PR" + ++seq,
        "+1202999" + String(seq).padStart(4, "0"),
        more.segment ?? "res",
        ownerId,
        status,
        more.daysAgo ?? 0,
      ],
    )
  ).rows[0].id;
}
const status = (id, actor, from, to, when = "now()") =>
  h.db.query(
    `INSERT INTO tenant.lead_activities(company_id,lead_id,actor_id,kind,details,created_at) VALUES($1,$2,$3,'lead.status_changed',$4,${when})`,
    [owner.companyId, id, actor, { from, to }],
  );
async function cold(ownerId) {
  return (
    await h.db.query(
      "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id",
      [owner.companyId, "C" + ++seq, "+1202666" + String(seq).padStart(4, "0"), ownerId, owner.id],
    )
  ).rows[0].id;
}
const coldAct = (id, actor, kind, outcome = null, details = {}) =>
  h.db.query(
    "INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,outcome,details) VALUES($1,$2,$3,$4,$5,$6)",
    [owner.companyId, id, actor, kind, outcome, details],
  );
async function deal(leadId, agentId, dealStatus, value, contractedDaysAgo = null) {
  await h.db.query(
    `INSERT INTO tenant.brokerage_deals(company_id,lead_id,agent_id,client_name,client_phone,selling_type,status,approval_status,developer_id,project_id,created_by,unit_value_minor,contracted_at)
     VALUES($1,$2,$3,'Client','+201000000002','primary',$4,'approved',$5,$6,$3,$7,CASE WHEN $8::int IS NULL THEN NULL ELSE now()-make_interval(days=>$8::int) END)`,
    [owner.companyId, leadId, agentId, dealStatus, developer, project, value, contractedDaysAgo],
  );
}

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.company = { type: "brokerage" };
  owner.permissions.push("team.read", "team.manage");
  await h.db.query("UPDATE platform.companies SET company_type='brokerage' WHERE id=$1", [owner.companyId]);
  h.state.principal = owner;
  leaderAccount = await employee("PeriodLeader", "team_lead");
  const agentAccount = await employee("PeriodAgent");
  const outsideAccount = await employee("PeriodOutside");
  leader = leaderAccount.user_id;
  agent = agentAccount.user_id;
  outsider = outsideAccount.user_id;
  team = (
    await h.post("team/groups", { name: "Period Team", leadUserId: leader, memberUserIds: [agent] })
  ).body;
  developer = (await h.post("brokerage/developers", { requestId: randomUUID(), name: "Dev" })).body.id;
  project = (
    await h.post("brokerage/projects", {
      requestId: randomUUID(),
      developerId: developer,
      code: "PR1",
      name: "Project",
      location: "Cairo",
      segment: "res",
    })
  ).body.id;

  // Leads: a closed deal, an EOI deal in the pipeline, one lost, one commercial, one unassigned.
  const closed = await lead(agent, "closed_deal");
  await status(closed, agent, "new_lead", "meeting_scheduled");
  await status(closed, agent, "meeting_scheduled", "closed_deal");
  await deal(closed, agent, "contracted", 5000000, 2);
  const eoi = await lead(agent, "eoi");
  await deal(eoi, agent, "eoi", 3000000);
  const lost = await lead(agent, "low_budget");
  await status(lost, agent, "new_lead", "low_budget");
  await lead(agent, "potential", { segment: "com" });
  await lead(null, "new_lead", { daysAgo: 3 });
  await lead(outsider, "new_lead", { daysAgo: 60 }); // before the range
  // Tasks: one overdue, one done.
  await h.db.query(
    `INSERT INTO tenant.tasks(company_id,public_id,title,lead_id,assignee_id,due_date,priority,status,created_by)
     VALUES($1,'T-PR1','{"en":"Call","ar":"اتصال"}',$2,$3,(now() AT TIME ZONE 'Africa/Cairo')::date-2,'med','open',$3)`,
    [owner.companyId, eoi, agent],
  );
  await h.db.query(
    `INSERT INTO tenant.tasks(company_id,public_id,title,assignee_id,due_date,priority,status,completed_at,completed_by,created_by)
     VALUES($1,'T-PR2','{"en":"Done","ar":"تم"}',$2,(now() AT TIME ZONE 'Africa/Cairo')::date,'med','done',now(),$2,$2)`,
    [owner.companyId, agent],
  );
  // Cold calls: one untouched, one called and moved to the pipeline, one waiting with nobody.
  await cold(agent);
  const moved = await cold(agent);
  await h.db.query("UPDATE tenant.cold_calls SET last_called_at=now(),outcome='interested',pipeline_status='potential' WHERE id=$1", [moved]);
  await coldAct(moved, agent, "call", "interested");
  await coldAct(moved, agent, "pipeline_status", null, { from: "", to: "potential" });
  await cold(null);
  await h.db.query(
    "INSERT INTO tenant.cold_call_pulls(company_id,user_id,leader_user_id,cold_call_ids) VALUES($1,$2,$3,$4)",
    [owner.companyId, agent, leader, [moved]],
  );
});
after(() => h?.close());

test("team performance and cold-call numbers per agent over the last 30 days", async () => {
  h.state.principal = owner;
  const r = (await h.get("reports/period")).body;
  assert.equal(r.kind, "brokerage");
  assert.equal(r.scope, "company");
  const a = r.agents.find((x) => x.id === agent);
  assert.equal(a.newl, 4);
  assert.equal(a.openl, 2); // EOI and potential; closed and lost are out
  assert.equal(a.won, 1);
  assert.equal(a.signedDeals, 1);
  assert.equal(a.signed, "5000000");
  assert.equal(a.pipe, "3000000");
  assert.equal(a.lost, 1);
  assert.equal(a.tOpen, 1);
  assert.equal(a.tOver, 1);
  assert.equal(a.tDone, 1);
  // The one moved to the pipeline stays an open cold call, so both are assigned.
  assert.equal(a.asg, 2);
  assert.equal(a.nw, 1);
  assert.equal(a.wk, 1);
  assert.equal(a.calls, 1);
  assert.equal(a.reached, 1);
  assert.equal(a.moved, 1);
  assert.equal(a.pulled, 1);
  assert.equal(r.cold.waiting, 1);
  assert.deepEqual(r.cold.outcomes, [{ outcome: "interested", count: 1 }]);
  const t = r.teams.find((x) => x.id === team.id);
  assert.equal(t.signed, "5000000");
  assert.equal(t.newl, a.newl + (r.agents.find((x) => x.id === leader)?.newl ?? 0));
});

test("sales & pipeline: statuses now, funnel for leads created in the range, months, unassigned", async () => {
  h.state.principal = owner;
  const r = (await h.get("reports/period")).body;
  const st = Object.fromEntries(r.sales.statuses.map((x) => [x.status, x.count]));
  assert.equal(st.closed_deal, 1);
  assert.equal(st.low_budget, 1);
  const f = Object.fromEntries(r.sales.funnel.map((x) => [x.key, x.count]));
  assert.equal(f.leads, 5); // created in the last 30 days (the 60-day one is out)
  assert.equal(f.meeting_scheduled, 2); // the closed one passed it; EOI is later on the ladder
  assert.equal(f.eoi, 2);
  assert.equal(f.closed_deal, 1);
  assert.equal(r.sales.months.length, 6);
  assert.equal(r.sales.months.at(-1).res === "5000000" || r.sales.months.at(-2).res === "5000000", true);
  assert.equal(r.sales.unassigned.total, 1);
  assert.equal(r.sales.unassigned.items.length, 1);
});

test("segment, range and validation", async () => {
  h.state.principal = owner;
  const com = (await h.get("reports/period?segment=com")).body;
  assert.equal(com.agents.find((x) => x.id === agent).openl, 1);
  assert.equal(com.agents.find((x) => x.id === agent).signed, "0");
  const old = (await h.get("reports/period?from=2020-01-01&to=2020-01-31")).body;
  assert.equal(old.summary.newl, 0);
  await h.get("reports/period?from=2026-02-01&to=2026-01-01", 400);
  await h.get("reports/period?from=2020-01-01&to=2022-01-01", 400);
  await h.get("reports/period?to=2999-01-01", 400);
});

test("a Team Leader gets their team only, no unassigned list, and waiting = their queue", async () => {
  h.state.principal = await profile(leaderAccount);
  const r = (await h.get("reports/period")).body;
  assert.equal(r.scope, "team");
  assert.equal(r.agents.some((x) => x.id === outsider), false);
  assert.equal(r.sales.unassigned.total, 0);
  assert.equal(r.cold.waiting, 0);
  h.state.principal = owner;
});
