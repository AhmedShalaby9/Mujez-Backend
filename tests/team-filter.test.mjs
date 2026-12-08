import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
let h, owner, leader, member, outside, team;
let seq = 0;
async function staff(name, role = "agent") {
  const invite = (
    await h.post("team/invite", { name, email: name + "@filter.test", role })
  ).body;
  await h.post(
    "team/activate",
    { token: invite.token, password: "team-filter-fixture-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [invite.accountId],
    )
  ).rows[0];
  return new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
}
const phone = () => "+1202556" + String(++seq).padStart(4, "0");
const lead = (name, ownerId) =>
  h.post("leads", {
    requestId: randomUUID(),
    name,
    phone: phone(),
    segment: "res",
    want: "Apartment",
    source: "manual",
    ownerId,
  });
const cold = (name, ownerId) =>
  h.db.query(
    "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by) VALUES($1,$2,$3,$4,$4)",
    [owner.companyId, name, phone(), ownerId],
  );
const names = (items, pick = (x) => x.name) => items.map(pick).sort();
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  owner.company = { type: "brokerage" };
  leader = await staff("FilterLeader", "team_lead");
  member = await staff("FilterMember");
  outside = await staff("FilterOutside");
  team = (
    await h.post("team/groups", {
      name: "Filter Team",
      leadUserId: leader.id,
      memberUserIds: [member.id],
    })
  ).body;
  for (const [n, id] of [
    ["Leader lead", leader.id],
    ["Member lead", member.id],
    ["Outside lead", outside.id],
  ]) {
    await lead(n, id);
    await cold(n.replace("lead", "contact"), id);
  }
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = owner;
});
test("leads and cold calls filter by team: its members and its leader only", async () => {
  const leads = (await h.get("leads?teamId=" + team.id)).body.items;
  assert.deepEqual(
    names(leads, (l) => l.name.en),
    ["Leader lead", "Member lead"],
  );
  const contacts = (
    await h.get("cold-calls?status=all&limit=100&teamId=" + team.id)
  ).body.items;
  assert.deepEqual(names(contacts), ["Leader contact", "Member contact"]);
  // Combined with an owner filter it narrows further.
  assert.deepEqual(
    names(
      (await h.get(`leads?teamId=${team.id}&ownerId=${member.id}`)).body.items,
      (l) => l.name.en,
    ),
    ["Member lead"],
  );
  await h.get("leads?teamId=not-a-uuid", 400);
  await h.get("cold-calls?teamId=not-a-uuid", 400);
});
test("the options list the teams to filter by", async () => {
  const leadTeams = (await h.get("leads/options")).body.teams;
  assert.ok(leadTeams.some((t) => t.id === team.id && t.leadName));
  const coldTeams = (await h.get("cold-calls/options")).body.filterTeams;
  assert.ok(coldTeams.some((t) => t.id === team.id));
});
test("a team filter never widens what someone can see", async () => {
  h.state.principal = member;
  const own = (await h.get("leads?teamId=" + team.id)).body.items;
  assert.deepEqual(
    names(own, (l) => l.name.en),
    ["Member lead"],
  );
  assert.deepEqual((await h.get("leads/options")).body.teams, []);
});
