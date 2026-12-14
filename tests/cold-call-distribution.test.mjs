import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
import { runColdCallSweep } from "../dist/modules/sales/cold-calls/cold-call-expiry.js";

let h, owner, other, leader, advisor, senior, solo, team;
let seq = 0;
const b = (x) => ({ requestId: randomUUID(), ...x });
async function employee(name, role) {
  const invite = (
    await h.post("team/invite", { name, email: name + "@dist.test", role })
  ).body;
  await h.post(
    "team/activate",
    { token: invite.token, password: "distribution-fixture-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [invite.accountId],
    )
  ).rows[0];
  return profileOf(account);
}
const profileOf = async (account) => {
  const p = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
  p.company = { type: "brokerage" };
  return p;
};
const profile = async (email) =>
  profileOf(
    (
      await h.db.query(
        "SELECT * FROM platform.company_employee_accounts WHERE email=$1",
        [email.toLowerCase()],
      )
    ).rows[0],
  );
async function upload(source, count, fields = {}, status = 201) {
  const rows = Array.from(
    { length: count },
    () => `Contact ${++seq},+1202557${String(seq).padStart(4, "0")}`,
  );
  let r = h
    .api()
    .post("/api/v1/cold-calls/import")
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64));
  for (const [k, v] of Object.entries({
    requestId: randomUUID(),
    nameColumn: 1,
    phoneColumn: 2,
    source,
    ...fields,
  }))
    r = r.field(k, v);
  return r
    .attach("file", Buffer.from("name,phone\n" + rows.join("\n")), {
      filename: "list.csv",
      contentType: "text/csv",
    })
    .expect(status);
}
const list = async (query = "") =>
  (await h.get("cold-calls?status=all&limit=100" + query)).body.items;
const bySource = async (source) =>
  (await list("&source=" + encodeURIComponent(source))).sort((a, z) =>
    a.name.localeCompare(z.name, "en", { numeric: true }),
  );
const history = async (id) =>
  (await h.get(`cold-calls/${id}/history`)).body.history;
const expire = (source) =>
  h.db.query(
    "UPDATE tenant.cold_calls SET assignment_expires_at=now()-interval '1 minute' WHERE source=$1 AND assignment_expires_at IS NOT NULL",
    [source],
  );

before(async () => {
  h = await tenantHarness();
  [owner, other] = h.principals;
  owner.company = { type: "brokerage" };
  other.company = { type: "brokerage" };
  owner.permissions.push("team.read", "team.manage");
  leader = await employee("Leader", "expert");
  advisor = await employee("Advisor", "property_advisor");
  senior = await employee("Senior", "senior");
  solo = await employee("Solo", "property_consultant");
  team = (
    await h.post("team/groups", {
      name: "Distribution team",
      leadUserId: leader.id,
      memberUserIds: [leader.id, advisor.id, senior.id],
    })
  ).body;
  // Leading the team promotes them to Team Leader.
  leader = await profile(leader.email);
});
after(async () => h?.close());
afterEach(() => {
  h.state.principal = owner;
});

test("uploads accept an assignee together with a long Arabic source, or stay unassigned", async () => {
  const long = "م".repeat(120);
  await upload(long, 1, { ownerId: solo.id });
  assert.equal((await bySource(long))[0].ownerId, solo.id);
  await upload("Pool", 3, { unassigned: "true" });
  const pool = await bySource("Pool");
  assert.deepEqual(
    pool.map((r) => r.ownerId),
    [null, null, null],
  );
  assert.equal(pool[0].canMarkPotential, false);
  assert.equal((await list("&assignment=unassigned")).length, 3);
  // Waiting contacts are visible to managers only.
  h.state.principal = solo;
  assert.equal((await bySource("Pool")).length, 0);
  h.state.principal = {
    ...solo,
    role: "sales_manager",
    roles: ["sales_manager"],
    scope: "company",
  };
  assert.equal((await bySource("Pool")).length, 0);
  h.state.principal = other;
  assert.equal((await bySource("Pool")).length, 0);
});

test("only the admin or a Sales Admin distributes a source, once, for the chosen days", async () => {
  await upload("Fair", 4, { unassigned: "true" });
  for (const user of [solo, leader]) {
    h.state.principal = user;
    await h.post(
      "cold-calls/distribute",
      b({ source: "Fair", ownerId: solo.id }),
      403,
    );
  }
  h.state.principal = owner;
  await h.post("cold-calls/distribute", b({ source: "Fair" }), 400);
  await h.post(
    "cold-calls/distribute",
    b({ source: "Fair", ownerId: solo.id, teamId: team.id }),
    400,
  );
  await h.post(
    "cold-calls/distribute",
    b({ source: "Fair", ownerId: solo.id, days: 0 }),
    400,
  );
  const options = (await h.get("cold-calls/options")).body;
  assert.equal(options.canDistribute, true);
  assert.equal(
    options.distributable.find((s) => s.source === "Fair").available,
    4,
  );
  assert.equal(options.teams[0].leadName, "Leader");
  h.state.principal = {
    ...solo,
    roles: ["property_consultant", "sales_admin"],
    scope: "company",
  };
  const request = b({ source: "Fair", ownerId: solo.id });
  const done = (await h.post("cold-calls/distribute", request)).body;
  assert.equal(done.assigned, 4);
  const hours = (Date.parse(done.expiresAt) - Date.now()) / 3600000;
  assert.ok(hours > 23.9 && hours <= 24.1, "default is one day");
  assert.deepEqual((await h.post("cold-calls/distribute", request)).body, done);
  await h.post(
    "cold-calls/distribute",
    b({ source: "Fair", ownerId: advisor.id }),
    409,
  );
  const [first] = await bySource("Fair");
  const [entry] = await history(first.id);
  assert.equal(entry.kind, "assigned");
  assert.equal(entry.details.distribution, true);
});

test("when the period ends only untouched, unanswered and busy contacts are released", async () => {
  await upload("Expo", 6, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Expo", ownerId: solo.id, days: 3 }),
  );
  const rows = await bySource("Expo");
  h.state.principal = solo;
  const call = (row, outcome, more = {}) =>
    h.post(`cold-calls/${row.id}/calls`, b({ version: 1, outcome, ...more }));
  const future = (
    await h.db.query(
      `SELECT to_char((now() AT TIME ZONE 'Africa/Cairo')+interval '5 days','YYYY-MM-DD"T"HH24:MI') AS v`,
    )
  ).rows[0].v;
  await call(rows[1], "no_answer");
  await call(rows[2], "busy");
  await call(rows[3], "interested");
  await call(rows[4], "callback", { followUpAt: future });
  await call(rows[5], "no_answer", { followUpAt: future });
  // Nothing happens before the period ends.
  assert.equal((await runColdCallSweep(h.database)).released, 0);
  await expire("Expo");
  const swept = await runColdCallSweep(h.database);
  assert.deepEqual(swept, { released: 3, failed: 0 });
  assert.equal((await runColdCallSweep(h.database)).released, 0);
  assert.deepEqual(
    (await bySource("Expo")).map((r) => r.name),
    [rows[3], rows[4], rows[5]].map((r) => r.name),
  );
  h.state.principal = owner;
  const after = await bySource("Expo");
  // They go back to the manager who handed them out.
  assert.deepEqual(
    after.map((r) => r.ownerId),
    [owner.id, owner.id, owner.id, solo.id, solo.id, solo.id],
  );
  assert.ok(after.every((r) => r.assignmentExpiresAt === null));
  assert.ok(after.slice(0, 3).every((r) => r.returnedAt));
  assert.equal(
    after[1].outcome,
    "no_answer",
    "an expired one keeps its history",
  );
  const [entry] = await history(rows[0].id);
  assert.equal(entry.kind, "unassigned");
  assert.equal(entry.actor, null);
  assert.equal(entry.details.reason, "expired");
  assert.equal(entry.details.returnedToId, owner.id);
  assert.equal(
    (await list("&assignment=returned")).filter((r) => r.source === "Expo")
      .length,
    3,
  );
  const told = (
    await h.db.query(
      "SELECT title FROM tenant.notifications WHERE user_id=$1 AND kind='cold_call.returned'",
      [owner.id],
    )
  ).rows;
  assert.deepEqual(
    told.map((r) => r.title),
    ["3 cold calls came back to you · their time ended"],
  );
  // The manager hands them out again like the pool.
  const again = (
    await h.post(
      "cold-calls/distribute",
      b({ source: "Expo", ownerId: advisor.id }),
    )
  ).body;
  assert.equal(again.assigned, 3);
  assert.equal((await list("&assignment=returned")).length, 0);
});

test("Not interested goes straight back to the manager and starts clean for the next salesperson", async () => {
  await upload("Cold NI", 1, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Cold NI", ownerId: solo.id, days: 3 }),
  );
  let [row] = await bySource("Cold NI");
  h.state.principal = solo;
  await h.post(
    `cold-calls/${row.id}/notes`,
    b({ version: row.version, notes: "Asked for a brochure" }),
  );
  [row] = await bySource("Cold NI");
  const done = (
    await h.post(
      `cold-calls/${row.id}/calls`,
      b({
        version: row.version,
        outcome: "not_interested",
        notes: "Too expensive for him",
      }),
    )
  ).body;
  assert.equal(done.returned, true);
  assert.equal(
    (await bySource("Cold NI")).length,
    0,
    "gone from the salesperson",
  );
  h.state.principal = owner;
  [row] = await bySource("Cold NI");
  assert.equal(row.ownerId, owner.id);
  assert.equal(row.outcome, null);
  assert.equal(row.followUpAt, null);
  assert.ok(row.returnedAt);
  assert.equal(
    row.lastComment,
    "Too expensive for him",
    "the manager sees the feedback",
  );
  const managerView = await history(row.id);
  assert.ok(
    managerView.some(
      (a) =>
        a.kind === "unassigned" &&
        a.details.reason === "not_interested" &&
        a.details.returnedToId === owner.id,
    ),
  );
  assert.ok(
    managerView.some((a) => a.notes === "Too expensive for him" && a.previous),
  );
  // Handed to someone else: they see none of it.
  await h.post(
    "cold-calls/assign",
    b({ ownerId: advisor.id, items: [{ id: row.id, version: row.version }] }),
  );
  h.state.principal = advisor;
  [row] = await bySource("Cold NI");
  assert.equal(row.lastComment, null);
  assert.equal(row.returnedAt, null);
  const fresh = (await h.get(`cold-calls/${row.id}/history`)).body;
  assert.deepEqual(
    fresh.history.map((a) => a.kind),
    ["assigned"],
  );
  assert.equal(fresh.total, 1);
  // Wrong number stays closed with its salesperson.
  h.state.principal = owner;
  await upload("Cold WN", 1, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Cold WN", ownerId: solo.id }),
  );
  let [wn] = await bySource("Cold WN");
  h.state.principal = solo;
  const r = (
    await h.post(
      `cold-calls/${wn.id}/calls`,
      b({ version: wn.version, outcome: "wrong_number" }),
    )
  ).body;
  assert.equal(r.returned, undefined);
  [wn] = await bySource("Cold WN");
  assert.equal(wn.ownerId, solo.id);
  assert.equal(wn.outcome, "wrong_number");
});

test("a contact whose manager can no longer hand it out goes to the unassigned pool", async () => {
  await upload("Orphan", 1, { unassigned: "true" });
  // A Sales Admin for this request only: in the records they are a consultant.
  h.state.principal = {
    ...solo,
    roles: ["property_consultant", "sales_admin"],
    scope: "company",
  };
  await h.post(
    "cold-calls/distribute",
    b({ source: "Orphan", ownerId: advisor.id }),
  );
  h.state.principal = owner;
  await expire("Orphan");
  await runColdCallSweep(h.database);
  const [row] = await bySource("Orphan");
  assert.equal(row.ownerId, null);
  assert.equal(row.returnedAt, null);
});

test("expired contacts are released on read even before the worker runs", async () => {
  await upload("Lazy", 1, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Lazy", ownerId: solo.id }),
  );
  await expire("Lazy");
  h.state.principal = solo;
  assert.equal((await bySource("Lazy")).length, 0);
});

test("a team's contacts go to its leader, who passes them on without changing the period", async () => {
  await upload("Team source", 2, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Team source", teamId: team.id, days: 2 }),
  );
  let rows = await bySource("Team source");
  assert.deepEqual(
    rows.map((r) => r.ownerId),
    [leader.id, leader.id],
  );
  const ends = rows[0].assignmentExpiresAt;
  h.state.principal = leader;
  const options = (await h.get("cold-calls/options")).body;
  assert.equal(options.canAssign, true);
  assert.equal(options.canDistribute, false);
  for (const member of [advisor, senior])
    assert.ok(options.owners.some((o) => o.id === member.id));
  assert.ok(!options.owners.some((o) => o.id === solo.id));
  await h.post(
    "cold-calls/assign",
    b({ ownerId: advisor.id, items: [{ id: rows[0].id, version: 1 }] }),
  );
  rows = await bySource("Team source");
  assert.equal(rows[0].ownerId, advisor.id);
  assert.equal(rows[0].assignmentExpiresAt, ends);
});

test("a manager's assignment has no end and lasts until revoked", async () => {
  await upload("Manual", 1, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Manual", ownerId: solo.id }),
  );
  let [row] = await bySource("Manual");
  // Assigning the same person makes a timed assignment permanent.
  await h.post(
    "cold-calls/assign",
    b({ ownerId: solo.id, items: [{ id: row.id, version: row.version }] }),
  );
  [row] = await bySource("Manual");
  assert.equal(row.assignmentExpiresAt, null);
  await runColdCallSweep(h.database);
  assert.equal((await bySource("Manual"))[0].ownerId, solo.id);
  h.state.principal = leader;
  await h.post(
    "cold-calls/revoke",
    b({ items: [{ id: row.id, version: row.version }] }),
    403,
  );
  h.state.principal = owner;
  const revoked = (
    await h.post(
      "cold-calls/revoke",
      b({ items: [{ id: row.id, version: row.version }] }),
    )
  ).body;
  assert.equal(revoked.revoked, 1);
  [row] = await bySource("Manual");
  assert.equal(row.ownerId, null);
  assert.equal((await history(row.id))[0].details.reason, "revoked");
  await h.post(
    `cold-calls/${row.id}/pipeline-status`,
    b({ version: row.version, status: "potential" }),
    409,
  );
});

test("a team's contacts can be split evenly at random among its members, with or without the leader", async () => {
  const counts = (rows) =>
    rows.reduce((m, r) => ({ ...m, [r.ownerId]: (m[r.ownerId] ?? 0) + 1 }), {});
  await upload("Split members", 30, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Split members", ownerId: solo.id, split: "members" }),
    400,
  );
  await h.post(
    "cold-calls/distribute",
    b({ source: "Split members", teamId: team.id, split: "everyone" }),
    400,
  );
  const done = (
    await h.post(
      "cold-calls/distribute",
      b({ source: "Split members", teamId: team.id, split: "members" }),
    )
  ).body;
  assert.equal(done.assigned, 30);
  assert.deepEqual(counts(await bySource("Split members")), {
    [advisor.id]: 15,
    [senior.id]: 15,
  });
  assert.deepEqual(
    done.perOwner.map((x) => x.assigned),
    [15, 15],
  );
  const [entry] = await history((await bySource("Split members"))[0].id);
  assert.equal(entry.details.teamName, "Distribution team");

  await upload("Split all", 10, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Split all", teamId: team.id, split: "all" }),
  );
  const shares = Object.values(counts(await bySource("Split all"))).sort();
  assert.deepEqual(shares, [3, 3, 4]);
  const owners = new Set((await bySource("Split all")).map((r) => r.ownerId));
  assert.ok(
    owners.has(leader.id) && owners.has(advisor.id) && owners.has(senior.id),
  );
});
test("a distribution can hand out only part of a source, oldest uploads first, and the rest stays for later", async () => {
  await upload("Partial", 10, { unassigned: "true" });
  // An older upload of the same source goes out before the newer one.
  await upload("Partial", 3, { unassigned: "true" });
  await h.db.query(
    "UPDATE tenant.cold_calls SET created_at=now()-interval '1 day' WHERE source='Partial' AND phone IN (SELECT phone FROM tenant.cold_calls WHERE source='Partial' ORDER BY phone DESC LIMIT 3)",
  );
  await h.post(
    "cold-calls/distribute",
    b({ source: "Partial", teamId: team.id, split: "all", count: 14 }),
    400,
  );
  await h.post(
    "cold-calls/distribute",
    b({ source: "Partial", ownerId: solo.id, count: 0 }),
    400,
  );
  const done = (
    await h.post(
      "cold-calls/distribute",
      b({ source: "Partial", teamId: team.id, split: "all", count: 9 }),
    )
  ).body;
  assert.equal(done.assigned, 9);
  const rows = await bySource("Partial");
  assert.equal(rows.filter((r) => r.ownerId).length, 9);
  assert.ok(
    rows.slice(-3).every((r) => r.ownerId),
    "older upload first",
  );
  const available = (await h.get("cold-calls/options")).body.distributable.find(
    (s) => s.source === "Partial",
  ).available;
  assert.equal(available, 4);
  const rest = (
    await h.post(
      "cold-calls/distribute",
      b({ source: "Partial", ownerId: solo.id }),
    )
  ).body;
  assert.equal(rest.assigned, 4);
});

test("team members pull batches from their Team Leader's queue, and only after calling their last batch", async () => {
  // A team of its own, so the queue holds only this test's contacts.
  h.state.principal = owner;
  let pullLead = await employee("PullLead", "expert");
  const m1 = await employee("PullOne", "property_advisor");
  const m2 = await employee("PullTwo", "senior");
  const pullTeam = (
    await h.post("team/groups", {
      name: "Pull team",
      leadUserId: pullLead.id,
      memberUserIds: [pullLead.id, m1.id, m2.id],
    })
  ).body;
  pullLead = await profile(pullLead.email);
  await upload("Pull queue", 25, { unassigned: "true" });
  await h.post(
    "cold-calls/distribute",
    b({ source: "Pull queue", teamId: pullTeam.id, split: "leader", days: 5 }),
  );
  const status = async (who) => {
    h.state.principal = who;
    return (await h.get("cold-calls/pull")).body;
  };
  // Off by default: nobody pulls.
  let s = await status(m1);
  assert.equal(s.enabled, false);
  assert.equal(s.canPull, false);
  assert.equal(s.reason, "off");
  await h.post("cold-calls/pull", b({}), 409);
  // The admin turns it on with batches of 10; the Potential rule is untouched.
  h.state.principal = owner;
  const version = (await h.get("cold-calls/options")).body.settings.version;
  const saved = (
    await h.post(
      "cold-calls/settings",
      b({ pullEnabled: true, pullBatchSize: 10, version }),
    )
  ).body;
  assert.equal(saved.pullEnabled, true);
  assert.equal(saved.pullBatchSize, 10);
  assert.equal(saved.potentialCommentRequired, false);
  s = await status(m1);
  assert.deepEqual(
    [s.canPull, s.available, s.batchSize, s.leader.name],
    [true, 25, 10, "PullLead"],
  );
  // The leader and people outside a team don't pull.
  assert.equal((await status(pullLead)).reason, "leader");
  assert.equal((await status(solo)).reason, "no_team");
  h.state.principal = m1;
  const first = (await h.post("cold-calls/pull", b({}))).body;
  assert.equal(first.pulled, 10);
  const mine = (await list("&view=mine")).filter(
    (r) => r.source === "Pull queue",
  );
  assert.equal(mine.length, 10);
  // The period from the distribution carries over.
  assert.ok(mine.every((r) => r.assignmentExpiresAt));
  const [entry] = await history(mine[0].id);
  assert.equal(entry.kind, "assigned");
  assert.equal(entry.details.pulled, true);
  assert.equal(entry.details.previousOwnerName, "PullLead");
  // Not again until each of them has a logged call.
  s = await status(m1);
  assert.deepEqual(
    [s.canPull, s.reason, s.pending, s.lastBatch],
    [false, "finish_batch", 10, 10],
  );
  const blocked = (await h.post("cold-calls/pull", b({}), 409)).body;
  assert.equal(blocked.code, "pull_finish_batch");
  for (const r of mine)
    await h.post(
      `cold-calls/${r.id}/calls`,
      b({ version: r.version, outcome: "no_answer" }),
    );
  assert.equal((await status(m1)).canPull, true);
  // A teammate pulls the next ten; the last pull takes what is left.
  h.state.principal = m2;
  assert.equal((await h.post("cold-calls/pull", b({}))).body.pulled, 10);
  h.state.principal = m1;
  assert.equal((await h.post("cold-calls/pull", b({}))).body.pulled, 5);
  const left = (await list()).filter(
    (r) => r.source === "Pull queue" && r.ownerId === pullLead.id,
  );
  assert.equal(left.length, 0);
  h.state.principal = m2;
  const mineTwo = (await list("&view=mine")).filter(
    (r) => r.source === "Pull queue",
  );
  for (const r of mineTwo)
    await h.post(
      `cold-calls/${r.id}/calls`,
      b({ version: r.version, outcome: "busy" }),
    );
  s = await status(m2);
  assert.deepEqual([s.canPull, s.reason], [false, "empty"]);
  // Turn it back off for the other tests.
  h.state.principal = owner;
  await h.post(
    "cold-calls/settings",
    b({ pullEnabled: false, version: saved.version }),
  );
});
