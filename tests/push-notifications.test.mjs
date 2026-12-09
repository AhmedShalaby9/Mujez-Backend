import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
import {
  runPushSweep,
  queueCallbacksDue,
} from "../dist/modules/identity/notifications/push-sweep.js";
let h, owner, other, lead, agent, agent2, hr;
const b = (x) => ({ requestId: randomUUID(), ...x });
const TOKEN = "fcm-token-".padEnd(40, "a");
async function invite(name, roles) {
  h.state.principal = owner;
  const a = (
    await h.post("team/invite", { name, email: name + "@push.test", roles })
  ).body;
  await h.post(
    "team/activate",
    { token: a.token, password: "push-fixture-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [a.accountId],
    )
  ).rows[0];
  const p = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
  p.company = { type: "brokerage" };
  return p;
}
const inbox = async (user, kind) =>
  (
    await h.db.query(
      "SELECT kind,title,route,pushed_at FROM tenant.notifications WHERE user_id=$1 AND ($2::text IS NULL OR kind=$2) ORDER BY created_at",
      [user.id, kind ?? null],
    )
  ).rows;
before(async () => {
  h = await tenantHarness();
  [owner, other] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  owner.company = { type: "brokerage" };
  agent = await invite("PushAgent", ["agent", "employee"]);
  agent2 = await invite("PushAgentTwo", ["agent", "employee"]);
  hr = await invite("PushHr", ["hr_manager", "employee"]);
  h.state.principal = owner;
  lead = (
    await h.post("leads", {
      requestId: randomUUID(),
      name: "Push Lead",
      phone: "+12025557001",
      segment: "res",
      want: "Apartment",
      source: "manual",
      ownerId: agent.id,
    })
  ).body;
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = owner;
});
test("devices register, move with the phone and are removed on sign-out", async () => {
  h.state.principal = agent;
  await h.post("me/push-devices", {
    token: TOKEN,
    platform: "android",
    lang: "ar",
  });
  // Same phone, someone else signs in: the token moves to them.
  h.state.principal = agent2;
  await h.post("me/push-devices", { token: TOKEN, platform: "android" });
  let rows = (
    await h.db.query(
      "SELECT user_id,lang FROM tenant.push_devices WHERE token=$1",
      [TOKEN],
    )
  ).rows;
  assert.deepEqual(rows, [{ user_id: agent2.id, lang: "en" }]);
  await h.post("me/push-devices/remove", { token: TOKEN });
  rows = (
    await h.db.query("SELECT 1 FROM tenant.push_devices WHERE token=$1", [
      TOKEN,
    ])
  ).rows;
  assert.equal(rows.length, 0);
  await h.post("me/push-devices", { token: "short", platform: "android" }, 400);
  await h.post("me/push-devices", { token: TOKEN, platform: "windows" }, 400);
  h.state.principal = agent;
  await h.post("me/push-devices", {
    token: TOKEN,
    platform: "ios",
    lang: "ar",
  });
});
test("the lead owner hears about status changes and comments by others, never their own", async () => {
  // The admin changes the status and comments: the owner (agent) is told.
  h.state.principal = owner;
  let l = (
    await h.post(
      `leads/${lead.id}/status`,
      b({ version: lead.version, status: "hot_case" }),
    )
  ).body;
  l = (
    await h.post(
      `leads/${lead.id}/notes`,
      b({ version: l.version, note: "Call him before noon" }),
    )
  ).body;
  const status = await inbox(agent, "lead.status_changed_by_other");
  assert.equal(status.length, 1);
  assert.match(status[0].title, /Push Lead is now Hot Case · by /);
  const comments = await inbox(agent, "lead.commented");
  assert.equal(comments.length, 1);
  assert.match(
    comments[0].title,
    /commented on Push Lead: Call him before noon/,
  );
  // The owner acting on their own lead is not notified.
  h.state.principal = agent;
  l = (
    await h.post(
      `leads/${lead.id}/status`,
      b({ version: l.version, status: "potential" }),
    )
  ).body;
  await h.post(
    `leads/${lead.id}/notes`,
    b({ version: l.version, note: "Done" }),
  );
  assert.equal((await inbox(agent, "lead.status_changed_by_other")).length, 1);
  assert.equal((await inbox(agent, "lead.commented")).length, 1);
});
test("tasks notify the assignee when someone else assigns them", async () => {
  h.state.principal = owner;
  await h.db.query(
    `INSERT INTO tenant.tasks(company_id,public_id,title,assignee_id,due_date,priority,status,created_by) VALUES($1,'T-PUSH-1','{"en":"Visit the site","ar":"زيارة الموقع"}',$2,current_date,'med','open',$3)`,
    [owner.companyId, agent.id, owner.id],
  );
  await h.db.query(
    `INSERT INTO tenant.tasks(company_id,public_id,title,assignee_id,due_date,priority,status,created_by) VALUES($1,'T-PUSH-2','{"en":"My own task","ar":"مهمتي"}',$2,current_date,'med','open',$2)`,
    [owner.companyId, agent.id],
  );
  const tasks = await inbox(agent, "task.assigned");
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].title, /New task for you: Visit the site/);
});
test("a cold-call distribution is one notification per person with the count", async () => {
  h.state.principal = owner;
  for (let i = 0; i < 4; i++)
    await h.db.query(
      "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source) VALUES($1,$2,$3,NULL,$4,'Expo')",
      [owner.companyId, "Contact " + i, "+1202558900" + i, owner.id],
    );
  await h.post(
    "cold-calls/distribute",
    b({ source: "Expo", ownerId: agent2.id, count: 3 }),
  );
  const got = await inbox(agent2, "cold_calls.assigned");
  assert.equal(got.length, 1);
  assert.match(got[0].title, /^3 cold calls assigned to you · Expo · by /);
  // A comment by someone else on one of them reaches its owner.
  const one = (
    await h.db.query(
      "SELECT id,version FROM tenant.cold_calls WHERE owner_user_id=$1 LIMIT 1",
      [agent2.id],
    )
  ).rows[0];
  await h.post(
    `cold-calls/${one.id}/notes`,
    b({ version: one.version, notes: "Ask about the budget" }),
  );
  assert.equal((await inbox(agent2, "cold_call.commented")).length, 1);
});
test("callbacks that come due are queued once for the owner", async () => {
  const c = (
    await h.db.query(
      "SELECT id FROM tenant.cold_calls WHERE owner_user_id=$1 LIMIT 1",
      [agent2.id],
    )
  ).rows[0];
  await h.db.query(
    "UPDATE tenant.cold_calls SET follow_up_at=now()-interval '5 minutes' WHERE id=$1",
    [c.id],
  );
  await queueCallbacksDue(h.database);
  await queueCallbacksDue(h.database);
  const due = await inbox(agent2, "cold_call.callback_due");
  assert.equal(due.length, 1);
  assert.match(due[0].title, /^Time to call back Contact/);
});
test("salary advances reach HR when requested and the employee when decided", async () => {
  h.state.principal = agent;
  const firstDue = new Date(Date.now() + 40 * 86400000)
    .toISOString()
    .slice(0, 10);
  const adv = (
    await h.post(
      "hr-resources/advances",
      b({
        amountMinor: "250000",
        mode: "lump_sum",
        installments: 1,
        firstDue,
        reason: "School fees",
      }),
    )
  ).body;
  const asked = await inbox(hr, "advance.requested");
  assert.equal(asked.length, 1);
  assert.match(
    asked[0].title,
    /Salary advance request from PushAgent · 2,500 EGP/,
  );
  assert.equal((await inbox(owner, "advance.requested")).length, 1);
  h.state.principal = hr;
  const d = (await h.get("hr-resources/advances/" + adv.id)).body;
  await h.post(
    "hr-resources/advances/" + adv.id + "/action",
    b({ version: d.version, action: "approve" }),
  );
  const decided = await inbox(agent, "advance.decided");
  assert.equal(decided.length, 1);
  assert.match(decided[0].title, /was approved$/);
});
test("the push sweep sends wanted kinds to each device, clears the queue and drops dead tokens", async () => {
  // Another device of the agent whose token is no longer valid.
  await h.db.query(
    "INSERT INTO tenant.push_devices(company_id,user_id,token,platform) VALUES($1,$2,$3,'android')",
    [owner.companyId, agent.id, "dead-token-".padEnd(40, "z")],
  );
  const calls = [];
  const fcm = {
    send: async (token, m) => {
      calls.push({ token, ...m });
      return token.startsWith("dead") ? "invalid_token" : "sent";
    },
  };
  const r = await runPushSweep(h.database, fcm);
  const mine = calls.filter((c) => c.token === TOKEN);
  assert.ok(mine.length >= 4, "the agent's phone got their notifications");
  const status = mine.find(
    (c) => c.data.kind === "lead.status_changed_by_other",
  );
  assert.equal(status.title, "تغيرت حالة العميل");
  assert.equal(status.data.route, "/company/leads?leadId=" + lead.id);
  assert.ok(r.removed >= 1);
  assert.equal(
    (
      await h.db.query(
        "SELECT 1 FROM tenant.push_devices WHERE token LIKE 'dead%'",
      )
    ).rows.length,
    0,
  );
  assert.equal(
    (
      await h.db.query(
        "SELECT 1 FROM tenant.notifications WHERE pushed_at IS NULL",
      )
    ).rows.length,
    0,
  );
  // Nothing is sent twice.
  calls.length = 0;
  await runPushSweep(h.database, fcm);
  assert.equal(calls.length, 0);
  // Without Firebase the queue is still cleared, nothing is sent.
  h.state.principal = agent;
  await h.post("me/push-devices/test", {});
  await runPushSweep(h.database, null);
  assert.equal(
    (
      await h.db.query(
        "SELECT 1 FROM tenant.notifications WHERE pushed_at IS NULL",
      )
    ).rows.length,
    0,
  );
  // Other companies never see these devices.
  h.state.principal = other;
  await h.post("me/push-devices/remove", { token: TOKEN });
  assert.equal(
    (
      await h.db.query("SELECT 1 FROM tenant.push_devices WHERE token=$1", [
        TOKEN,
      ])
    ).rows.length,
    1,
  );
});
