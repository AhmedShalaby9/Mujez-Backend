import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";

let h, owner, other, team;
const people = {};
const invite = (key, role, placement, status = 201) =>
  h.post(
    "team/invite",
    {
      name: key,
      email: key + "@tree.test",
      role,
      ...(placement ? { placement } : {}),
    },
    status,
  );
const add = async (key, role, placement) => {
  const r = (await invite(key, role, placement)).body;
  people[key] = { id: r.userId, accountId: r.accountId };
  return people[key];
};
const tree = async () => {
  const body = (await h.get("team/hierarchy")).body;
  return {
    ...body,
    person: (key) => body.people.find((x) => x.userId === people[key].id),
    team: (name) => body.teams.find((x) => x.name === name),
  };
};
const place = (key, body, status = 201) =>
  h.post("team/hierarchy/" + people[key].id, body, status);
const roles = async (key, list, placement, status = 201) => {
  const r = await h
    .api()
    .post(`/api/v1/team/${people[key].accountId}/roles`)
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64))
    .send({
      roles: list,
      version: (
        await h.db.query("SELECT roles_version FROM tenant.users WHERE id=$1", [
          people[key].id,
        ])
      ).rows[0].roles_version,
      ...(placement ? { placement } : {}),
    });
  assert.equal(r.status, status, key + " " + JSON.stringify(r.body));
  return r;
};

before(async () => {
  h = await tenantHarness();
  [owner, other] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  await h.db.query(
    "UPDATE platform.companies SET company_type='brokerage' WHERE id=$1",
    [owner.companyId],
  );
  await h.db.query(
    "UPDATE platform.companies SET company_type='real_estate_office' WHERE id=$1",
    [other.companyId],
  );
});
after(async () => h?.close());
afterEach(() => {
  h.state.principal = owner;
});

test("a Team Leader is created with a new or existing team", async () => {
  await invite("nobody", "team_leader", undefined, 400);
  await add("lead", "team_leader", { newTeamName: "North" });
  let t = await tree();
  team = t.team("North");
  assert.equal(team.leadUserId, people.lead.id);
  assert.equal(t.person("lead").teamId, team.id);
  await invite("dup", "team_leader", { newTeamName: "north" }, 409);
  // A refused placement leaves no account behind.
  await invite("dup", "team_leader", { newTeamName: "South" });
  await add("agent", "expert", { teamId: team.id });
  assert.equal((await tree()).person("agent").teamId, team.id);
  // Taking over an existing team replaces its leader, who stays a member.
  await add("lead2", "team_leader", { leadsTeamId: team.id });
  t = await tree();
  assert.equal(t.team("North").leadUserId, people.lead2.id);
  assert.equal(t.person("lead").teamId, team.id);
});

test("managers take teams and directors take managers", async () => {
  await add("manager", "sales_manager", { managedTeamIds: [team.id] });
  await add("director", "sales_director", {
    managerUserIds: [people.manager.id],
  });
  await add("head", "head_of_sales");
  let t = await tree();
  assert.equal(t.team("North").managerUserId, people.manager.id);
  assert.equal(t.person("manager").directorUserId, people.director.id);
  await add("manager2", "sales_manager", {
    directorUserId: people.director.id,
    managedTeamIds: [team.id],
  });
  t = await tree();
  assert.equal(t.team("North").managerUserId, people.manager2.id);
  await place("manager2", { managedTeamIds: [], directorUserId: null });
  t = await tree();
  assert.equal(t.team("North").managerUserId, null);
  assert.equal(t.person("manager2").directorUserId, null);
});

test("each link must match the role", async () => {
  await place("agent", { managedTeamIds: [team.id] }, 400);
  await place("agent", { managerUserIds: [people.manager.id] }, 400);
  await place("manager", { directorUserId: people.head.id }, 400);
  await place("director", { managerUserIds: [people.agent.id] }, 400);
  await place("manager", { teamId: team.id }, 400);
  await place("lead2", { teamId: null }, 409);
  await invite("x", "expert", { newTeamName: "East" }, 400);
});

test("changing roles releases links and requires a team for a new leader", async () => {
  await place("manager", { managedTeamIds: [team.id] });
  await roles("director", ["senior"]);
  assert.equal((await tree()).person("manager").directorUserId, null);
  await roles("manager", ["senior"]);
  assert.equal((await tree()).team("North").managerUserId, null);
  await roles("agent", ["team_leader"], undefined, 400);
  await roles("agent", ["team_leader"], { newTeamName: "North" }, 409);
  await roles("agent", ["team_leader"], { newTeamName: "West" });
  assert.equal((await tree()).team("West").leadUserId, people.agent.id);
});

test("a team save can set its manager, and other companies cannot use these", async () => {
  await add("boss", "sales_manager");
  const current = (await tree()).team("North");
  await h.post("team/groups/" + current.id, {
    name: "North",
    leadUserId: current.leadUserId,
    memberUserIds: [current.leadUserId],
    managerUserId: people.boss.id,
    version: current.version,
  });
  assert.equal((await tree()).team("North").managerUserId, people.boss.id);
  h.state.principal = { ...other, permissions: [...owner.permissions] };
  await h.get("team/hierarchy", 400);
});
