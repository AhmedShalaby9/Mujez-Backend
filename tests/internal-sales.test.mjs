import "reflect-metadata";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { InternalSalesService } from "../dist/modules/platform/internal-sales/internal-sales.service.js";
import { SalesTasksService } from "../dist/modules/platform/internal-sales/sales-tasks.service.js";
import { runSalesPushSweep, queueSalesReminders, queueSalesTaskReminders } from "../dist/modules/identity/notifications/push-sweep.js";

const db = new PGlite();
const transact = async (work) => {
  await db.exec("BEGIN;SET LOCAL ROLE mujez_platform");
  try {
    const r = await work({ query: (sql, args) => db.query(sql, args) });
    await db.exec("COMMIT");
    return r;
  } catch (e) {
    await db.exec("ROLLBACK");
    throw e;
  }
};
let tasks, service, root, rep, other, billing;
const as = (id, perms) => ({ id, permissions: perms });
const SALES = ["sales.leads", "sales.pipeline", "sales.calendar", "sales.tasks"];
const boss = () => as(root, [...SALES, "sales.all"]);
const me = () => as(rep, SALES);
const them = () => as(other, SALES);

before(async () => {
  for (const f of (await readdir(new URL("../database/migrations/", import.meta.url))).sort())
    await db.exec(await readFile(new URL("../database/migrations/" + f, import.meta.url), "utf8"));
  const add = async (email, role) =>
    (
      await db.query(
        "INSERT INTO platform.users(name,email,status,role_id) SELECT $1,$1,'active',id FROM platform.roles WHERE key=$2 RETURNING id",
        [email, role],
      )
    ).rows[0].id;
  root = await add("root@test.example", "super_admin");
  rep = await add("rep@test.example", "internal_sales");
  other = await add("other@test.example", "internal_sales");
  billing = await add("billing@test.example", "billing_admin");
  service = new InternalSalesService({ platform: (w) => transact(w) });
  tasks = new SalesTasksService({ platform: (w) => transact(w) });
});
after(() => db.close());

test("the migration adds the internal sales role and gives Super Admin every sales permission", async () => {
  const roles = (await db.query("SELECT key,permissions FROM platform.roles")).rows;
  assert.deepEqual(roles.find((r) => r.key === "internal_sales").permissions, SALES);
  const su = roles.find((r) => r.key === "super_admin").permissions;
  for (const p of [...SALES, "sales.all"]) assert.ok(su.includes(p), p);
  // Still locked after the migration.
  await assert.rejects(() => db.query("UPDATE platform.roles SET permissions='{}' WHERE key='super_admin'"), /locked/);
});

test("the sales team is everyone whose role has a sales permission", async () => {
  const o = await service.options(me());
  const ids = o.owners.map((x) => x.id).sort();
  assert.deepEqual(ids, [root, rep, other].sort());
  assert.ok(!ids.includes(billing));
  assert.equal(o.canSeeAll, false);
  assert.equal((await service.options(boss())).canSeeAll, true);
});

test("a rep sees their leads and the unassigned pool, not a teammate's", async () => {
  const mine = await service.create(me(), { fullName: "Mine", phone: "01012345678" });
  assert.equal(mine.ownerId, rep);
  assert.equal(mine.phone, "+201012345678");
  const pool = await service.create(boss(), { fullName: "Pool", email: "POOL@x.example", source: "campaign", campaign: "Dec ads" });
  assert.equal(pool.ownerId, null);
  assert.equal(pool.email, "pool@x.example");
  const theirs = await service.create(them(), { fullName: "Theirs", phone: "+971501234567" });
  const seen = (await service.list(me(), {})).items.map((l) => l.fullName).sort();
  assert.deepEqual(seen, ["Mine", "Pool"]);
  await assert.rejects(() => service.detail(me(), theirs.id), /not found/);
  assert.equal((await service.list(boss(), {})).total, 3);
  // A rep cannot hand a lead to someone else; the boss can.
  await assert.rejects(() => service.update(me(), mine.id, { version: mine.version, ownerId: other }), /yourself/);
  const moved = await service.update(boss(), pool.id, { version: pool.version, ownerId: rep });
  assert.equal(moved.ownerName, "rep@test.example");
});

test("the same phone or email is never added twice", async () => {
  await assert.rejects(() => service.create(them(), { fullName: "Again", phone: "+20 101 234 5678" }), (e) => {
    assert.equal(e.response.code, "duplicate_lead");
    return true;
  });
  await assert.rejects(() => service.create(me(), { fullName: "No contact" }), /phone number or an email/);
});

test("moving through the pipeline: lost needs a reason, pipeline-only members can only move cards", async () => {
  const l = await service.create(me(), { fullName: "Stages", phone: "+201111111111" });
  await assert.rejects(() => service.update(me(), l.id, { version: l.version, stage: "lost" }), /why/);
  const lost = await service.update(me(), l.id, { version: l.version, stage: "lost", lostReason: "Too small" });
  assert.equal(lost.stage, "lost");
  assert.equal(lost.lostReason, "Too small");
  const back = await service.update(me(), l.id, { version: lost.version, stage: "contacted" });
  assert.equal(back.lostReason, null);
  await assert.rejects(() => service.update(me(), l.id, { version: lost.version, stage: "proposal" }), /changed/);
  const mover = as(rep, ["sales.pipeline"]);
  await assert.rejects(() => service.update(mover, l.id, { version: back.version, fullName: "Renamed" }), /between stages/);
  // The closed-out outcomes are their own stages and need no written reason.
  const busy = await service.update(me(), l.id, { version: back.version, stage: "low_budget" });
  assert.equal(busy.stage, "low_budget");
  await assert.rejects(() => service.update(me(), l.id, { version: busy.version, stage: "demo_done" }), /check constraint|violates/);
  const won = await service.update(mover, l.id, { version: busy.version, stage: "won" });
  assert.equal(won.stage, "won");
  const board = await service.list(me(), { stage: "won" });
  assert.equal(board.items.length, 1);
  assert.equal(board.stages.won, 1);
  assert.ok(board.stages.new >= 1);
});

test("a campaign import adds good rows and reports the rest", async () => {
  const r = await service.import(boss(), {
    campaign: "Meta Dec",
    rows: [
      { name: "A Co", phone: "01099999999", companyName: "A Realty", companyType: "brokerage", teamSize: "12" },
      { name: "Dup in file", phone: "+201099999999" },
      { name: "Dup in db", phone: "01012345678" },
      { name: "", phone: "01088888888" },
      { name: "Bad phone", phone: "abc" },
      { name: "No contact" },
      { name: "Mail only", email: "Mail@Only.example" },
    ],
  });
  assert.equal(r.created, 2);
  assert.deepEqual(
    r.skipped.map((s) => s.reason),
    ["duplicate", "duplicate", "missing_name", "invalid_phone", "missing_contact"],
  );
  const a = (await service.list(boss(), { search: "A Realty" })).items[0];
  assert.equal(a.source, "campaign");
  assert.equal(a.campaign, "Meta Dec");
  assert.equal(a.teamSize, 12);
  assert.equal(a.companyType, "brokerage");
});

test("calendar: booking a demo moves the lead, claims a pool lead, and each rep sees their own", async () => {
  const pool = await service.create(boss(), { fullName: "Demo me", phone: "+201222222222" });
  const start = new Date(Date.now() + 86400000).toISOString();
  const a = await service.addActivity(me(), { leadId: pool.id, kind: "demo", title: "Product demo", startsAt: start });
  assert.equal(a.status, "open");
  const l = await service.detail(me(), pool.id);
  assert.equal(l.stage, "online_meeting");
  assert.equal(l.ownerId, rep);
  assert.equal(l.nextActivityAt, start);
  assert.equal(l.activities.length, 1);
  const range = { from: new Date().toISOString(), to: new Date(Date.now() + 7 * 86400000).toISOString() };
  assert.equal((await service.calendar(me(), range)).items.length, 1);
  assert.equal((await service.calendar(them(), range)).items.length, 0);
  assert.equal((await service.calendar(boss(), range)).items.length, 1);
  await assert.rejects(() => service.changeActivity(them(), a.id, { version: a.version, status: "done" }), /not found/);
  const done = await service.changeActivity(me(), a.id, { version: a.version, status: "done" });
  assert.equal(done.status, "done");
  await assert.rejects(
    () => service.calendar(me(), { from: range.from, to: new Date(Date.now() + 90 * 86400000).toISOString() }),
    /two months/,
  );
});

test("a website demo request opens a pool lead once", async () => {
  const req = (
    await db.query(
      "INSERT INTO platform.demo_requests(request_id,fingerprint,full_name,company_name,email,phone) VALUES (gen_random_uuid(),'f','Web Lead','Web Co','web@x.example','01033333333') RETURNING id",
    )
  ).rows[0].id;
  const id = await transact((c) =>
    InternalSalesService.fromDemoRequest(c, { id: req, fullName: "Web Lead", companyName: "Web Co", email: "web@x.example", phone: "01033333333" }),
  );
  const again = await transact((c) =>
    InternalSalesService.fromDemoRequest(c, { id: req, fullName: "Web Lead", companyName: "Web Co", email: "WEB@x.example", phone: "+201033333333" }),
  );
  assert.equal(again, id);
  const l = await service.detail(boss(), id);
  assert.equal(l.source, "website");
  assert.equal(l.ownerId, null);
  assert.equal(l.demoRequestId, req);
});

test("archiving hides the lead and cancels its open activities", async () => {
  const l = await service.create(me(), { fullName: "Gone", phone: "+201444444444" });
  await service.addActivity(me(), { leadId: l.id, kind: "call", title: "Call", startsAt: new Date(Date.now() + 3600000).toISOString() });
  const fresh = await service.detail(me(), l.id);
  await service.archive(me(), l.id, { version: fresh.version });
  await assert.rejects(() => service.detail(me(), l.id), /not found/);
  const open = (await db.query("SELECT count(*)::int n FROM platform.sales_activities WHERE lead_id=$1 AND cancelled_at IS NULL", [l.id])).rows[0].n;
  assert.equal(open, 0);
});

test("feedback: comments and calls with an outcome, stage moves and assignments all land on the timeline", async () => {
  const l = await service.create(me(), { fullName: "Talk to me", phone: "+201555555555" });
  let d = await service.feedback(me(), l.id, { kind: "call", note: "Asked to call after 5pm", outcome: "call_back" });
  assert.equal(d.lastComment, "Asked to call after 5pm");
  await assert.rejects(() => service.feedback(me(), l.id, { kind: "comment", note: "x", outcome: "busy" }), /Only a call/);
  const moved = await service.update(me(), l.id, { version: d.version, stage: "callback" });
  await service.update(boss(), l.id, { version: moved.version, ownerId: other });
  d = await service.detail(boss(), l.id);
  assert.deepEqual(
    d.timeline.map((e) => e.kind),
    ["assign", "stage", "call", "created"],
  );
  const call = d.timeline.find((e) => e.kind === "call");
  assert.equal(call.details.outcome, "call_back");
  assert.equal(call.actor, "rep@test.example");
  assert.deepEqual(d.timeline.find((e) => e.kind === "stage").details, { from: "new", to: "callback" });
  assert.equal(d.timeline.find((e) => e.kind === "assign").details.toName, "other@test.example");
  // The rep no longer owns it, so they can't add feedback to a teammate's lead.
  await assert.rejects(() => service.feedback(me(), l.id, { kind: "comment", note: "hi" }), /not found/);
  const list = await service.list(boss(), { search: "Talk to me" });
  assert.equal(list.items[0].lastComment, "Asked to call after 5pm");
});

test("tasks: role has sales.tasks, buckets, own-scope assignment, lead link, done/cancel and lead timeline", async () => {
  const perms = (await db.query("SELECT permissions FROM platform.roles WHERE key='internal_sales'")).rows[0].permissions;
  assert.ok(perms.includes("sales.tasks"));
  const l = await service.create(me(), { fullName: "Task lead", phone: "+201666666666" });
  const opts = await tasks.options(me());
  assert.equal(opts.canAssign, false);
  assert.deepEqual(opts.assignees.map((u) => u.id), [rep]);
  const today = opts.today;
  const t = await tasks.create(me(), { title: "Send the proposal", leadId: l.id, priority: "high" });
  assert.equal(t.assignee.id, rep);
  assert.equal(t.dueDate, today);
  assert.equal(t.group, "today");
  assert.equal(t.lead.name, "Task lead");
  assert.match(t.reference, /^ST-\d{4}$/);
  await assert.rejects(() => tasks.create(me(), { title: "x", assigneeId: other }), /only assign tasks to yourself/);
  // A teammate without sales.all can't see it; the boss can, and can give it to them.
  await assert.rejects(() => tasks.detail(them(), t.id), /not found/);
  const late = await tasks.create(boss(), { title: "Old one", assigneeId: other, dueDate: "2020-01-01" });
  assert.equal(late.group, "overdue");
  assert.equal(late.overdue, true);
  const mine = await tasks.list(me(), {});
  assert.deepEqual(mine.items.map((x) => x.id), [t.id]);
  const everyone = await tasks.list(boss(), { status: "open" });
  assert.ok(everyone.summary.overdue >= 1 && everyone.summary.today >= 1);
  assert.equal((await tasks.list(boss(), { group: "overdue" })).items[0].id, late.id);
  // Lead detail shows its open tasks.
  assert.deepEqual((await service.detail(me(), l.id)).tasks.map((x) => x.id), [t.id]);
  const done = await tasks.status(me(), t.id, { version: t.version, action: "complete" });
  assert.equal(done.status, "done");
  assert.equal(done.completedBy.id, rep);
  await assert.rejects(() => tasks.update(me(), t.id, { version: done.version, title: "y" }), /Reopen/);
  const back = await tasks.status(me(), t.id, { version: done.version, action: "reopen" });
  await assert.rejects(() => tasks.status(me(), t.id, { version: back.version, action: "cancel", reason: "no" }), /10\+/);
  const edited = await tasks.update(me(), t.id, { version: back.version, title: "Send the new proposal", dueDate: "2099-01-01" });
  assert.equal(edited.group, "later");
  const cancelled = await tasks.status(me(), t.id, { version: edited.version, action: "cancel", reason: "Client asked to wait" });
  assert.equal(cancelled.cancelReason, "Client asked to wait");
  const d = await tasks.detail(me(), t.id);
  assert.deepEqual(d.history.map((h) => h.kind), ["cancelled", "updated", "reopened", "completed", "created"]);
  const timeline = (await service.detail(me(), l.id)).timeline.filter((e) => e.kind === "task");
  assert.deepEqual(timeline.map((e) => e.details.action), ["cancelled", "completed", "created"]);
  await assert.rejects(() => tasks.update(me(), t.id, { version: 1, title: "z" }), /changed/);
});

const inbox = async (user, kind) =>
  (await db.query("SELECT kind,title,route,pushed_at FROM platform.sales_notifications WHERE user_id=$1 AND ($2::text IS NULL OR kind=$2) ORDER BY created_at", [user, kind ?? null])).rows;

test("notifications: assigned leads, stage moves and comments by others, tasks, bookings, website requests; never your own", async () => {
  await db.exec("DELETE FROM platform.sales_notifications");
  const l = await service.create(boss(), { fullName: "Push lead", companyName: "Acme", phone: "+201777777777", ownerId: rep });
  assert.match((await inbox(rep, "sales.lead.assigned"))[0].title, /New lead for you: Push lead · Acme · by root@test.example/);
  assert.equal((await inbox(rep, "sales.lead.assigned"))[0].route, `/admin/sales-leads?leadId=${l.id}`);
  // The rep moving their own lead tells nobody; the boss moving it tells the rep.
  const mine = await service.update(me(), l.id, { version: l.version, stage: "contacted" });
  assert.equal((await inbox(rep, "sales.lead.stage_changed")).length, 0);
  await service.update(boss(), l.id, { version: mine.version, stage: "callback" });
  assert.match((await inbox(rep, "sales.lead.stage_changed"))[0].title, /Push lead is now Callback · by root/);
  await service.feedback(boss(), l.id, { kind: "comment", note: "Price sent" });
  assert.match((await inbox(rep, "sales.lead.commented"))[0].title, /commented on Push lead: Price sent/);
  await service.feedback(me(), l.id, { kind: "comment", note: "Thanks" });
  assert.equal((await inbox(root, "sales.lead.commented")).length, 0, "no owner other than rep");
  await tasks.create(boss(), { title: "Call Acme", assigneeId: rep, dueDate: "2099-02-01" });
  assert.match((await inbox(rep, "sales.task.assigned"))[0].title, /New task for you: Call Acme · due 2099-02-01/);
  await tasks.create(me(), { title: "My own" });
  assert.equal((await inbox(rep, "sales.task.assigned")).length, 1);
  const soon = new Date(Date.now() + 10 * 60000).toISOString();
  await service.addActivity(boss(), { leadId: l.id, kind: "demo", title: "Demo", startsAt: soon, ownerId: rep });
  assert.match((await inbox(rep, "sales.activity.booked"))[0].title, /booked a demo for you with Push lead/);
  // 15 minutes before, once.
  await queueSalesReminders({ platform: (w) => transact(w) });
  await queueSalesReminders({ platform: (w) => transact(w) });
  const reminders = await inbox(rep, "sales.activity.soon");
  assert.equal(reminders.length, 1);
  assert.match(reminders[0].title, /^Demo with Push lead at \d\d:\d\d · Demo$/);
  // Website demo requests go to whoever has sales.all.
  const reqId = crypto.randomUUID();
  await db.query(
    `INSERT INTO platform.demo_requests(id,request_id,fingerprint,full_name,company_name,email,phone) VALUES ($1,$2,'fp','Web Person','Web Co','web@example.test','+201888888888')`,
    [reqId, crypto.randomUUID()],
  );
  await transact((c) => InternalSalesService.fromDemoRequest(c, { id: reqId, fullName: "Web Person", companyName: "Web Co", email: "web@example.test", phone: "+201888888888" }));
  assert.match((await inbox(root, "sales.lead.website"))[0].title, /New demo request: Web Person · Web Co/);
  assert.equal((await inbox(rep, "sales.lead.website")).length, 0);
});

test("push sweep: sales notifications go to the person's phones, the queue clears, dead tokens are dropped; a token moves between company and sales accounts", async () => {
  const T1 = "sales-token-".padEnd(40, "a"), T2 = "sales-token-".padEnd(40, "b");
  await db.query("SELECT platform.claim_sales_push_token($1,$2,'ios','ar')", [rep, T1]);
  await db.query("SELECT platform.claim_sales_push_token($1,$2,'android','en')", [rep, T2]);
  await db.query("SELECT platform.claim_sales_push_token($1,$2,'android','en')", [other, T2]);
  assert.deepEqual((await db.query("SELECT user_id::text AS u,token FROM platform.sales_push_devices ORDER BY token")).rows.map((r) => [r.u, r.token]), [[rep, T1], [other, T2]]);
  await db.exec("UPDATE platform.sales_notifications SET pushed_at=now()");
  await transact((c) => c.query("INSERT INTO platform.sales_notifications(user_id,kind,title,route) VALUES($1,'sales.lead.assigned','New lead for you: X','/admin/sales-leads'),($2,'sales.task.assigned','New task for you: Y','/admin/sales-tasks')", [rep, other]));
  const sent = [];
  const fcm = { send: async (token, m) => (sent.push([token, m.title, m.body, m.data.route]), token === T2 ? "invalid_token" : "sent") };
  const r = await runSalesPushSweep({ platform: (w) => transact(w) }, fcm);
  assert.deepEqual(r, { sent: 1, removed: 1 });
  assert.deepEqual(sent.sort(), [[T1, "عميل جديد", "New lead for you: X", "/admin/sales-leads"], [T2, "New task", "New task for you: Y", "/admin/sales-tasks"]]);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM platform.sales_notifications WHERE pushed_at IS NULL")).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM platform.sales_push_devices WHERE token=$1", [T2])).rows[0].n, 0);
});

test("other need: saved on the lead, and required to move a lead to Needs another system", async () => {
  const l = await service.create(me(), { fullName: "Clinic owner", phone: "+201999999999", companyType: "other", otherNeed: "Medical clinic system" });
  assert.equal(l.otherNeed, "Medical clinic system");
  const l2 = await service.create(me(), { fullName: "Gym owner", phone: "+201999999998" });
  await assert.rejects(() => service.update(me(), l2.id, { version: l2.version, stage: "needs_other_system" }), /what system/);
  const moved = await service.update(me(), l2.id, { version: l2.version, stage: "needs_other_system", otherNeed: "Gym membership system" });
  assert.equal(moved.otherNeed, "Gym membership system");
  const ev = (await service.detail(me(), l2.id)).timeline.find((e) => e.kind === "stage");
  assert.equal(ev.note, "Gym membership system");
  // Already known: moving l needs no new text.
  assert.equal((await service.update(me(), l.id, { version: l.version, stage: "needs_other_system" })).stage, "needs_other_system");
});

test("task reminders: from 9:00 Cairo, one 'due today' and one 'overdue' per person per day", async () => {
  await db.exec("DELETE FROM platform.sales_notifications; UPDATE platform.sales_tasks SET status='done'");
  await tasks.create(boss(), { title: "Call Acme", assigneeId: rep, dueDate: "2099-03-10" });
  await tasks.create(boss(), { title: "Send proposal", assigneeId: rep, dueDate: "2099-03-10" });
  await tasks.create(boss(), { title: "Old follow-up", assigneeId: rep, dueDate: "2099-03-01" });
  await tasks.create(boss(), { title: "Tomorrow", assigneeId: rep, dueDate: "2099-03-11" });
  const run = (iso) => queueSalesTaskReminders({ platform: (w) => transact(w) }, new Date(iso));
  assert.equal(await run("2099-03-10T05:30:00Z"), 0, "07:30 Cairo is too early");
  assert.equal(await run("2099-03-10T07:05:00Z"), 2);
  assert.equal(await run("2099-03-10T12:00:00Z"), 0, "once a day");
  const due = (await inbox(rep, "sales.task.due"))[0], late = (await inbox(rep, "sales.task.overdue"))[0];
  assert.equal(due.title, "2 tasks due today: Call Acme, Send proposal");
  assert.equal(late.title, "Overdue: Old follow-up");
  assert.equal(due.route, "/admin/sales-tasks");
  assert.equal(await run("2099-03-11T07:05:00Z"), 2, "next day: Tomorrow is due, the rest overdue");
});

test("second number: saved with its name, searchable, cleared together", async () => {
  const l = await service.create(me(), { fullName: "Two phones", phone: "+201555000111", secondPhone: "01066667777", secondPhoneLabel: "Office" });
  assert.equal(l.secondPhone, "+201066667777");
  assert.equal(l.secondPhoneLabel, "Office");
  assert.equal((await service.list(me(), { search: "1066667777" })).items[0].id, l.id);
  await assert.rejects(() => service.update(me(), l.id, { version: l.version, secondPhone: "12" }), /country code/);
  const off = await service.update(me(), l.id, { version: l.version, secondPhone: null });
  assert.equal(off.secondPhone, null);
  assert.equal(off.secondPhoneLabel, null);
});
