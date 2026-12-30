import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";

// North:  director -> manager -> team North (lead, agent)
// South:  loneLead leads team South (outsider); no manager above it.
// plus a Head of Sales, and a manager not linked to anyone.
let h, owner, team, south;
const ids = {};
const accounts = {};
const leads = {};
const deals = {};
let seq = 0;
const profile = async (key) =>
  new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(
    (
      await h.db.query(
        "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
        [accounts[key]],
      )
    ).rows[0],
  );
const as = async (key) => {
  h.state.principal = {
    ...(await profile(key)),
    company: { type: "brokerage" },
  };
  return h.state.principal;
};
async function add(key, role, placement) {
  const r = (
    await h.post("team/invite", {
      name: key,
      email: key + "@sight.test",
      role,
      ...(placement ? { placement } : {}),
    })
  ).body;
  await h.post(
    "team/activate",
    { token: r.token, password: "sight-fixture-password-A1" },
    200,
  );
  ids[key] = r.userId;
  accounts[key] = r.accountId;
}
const names = (items) =>
  items
    .map((x) => Object.keys(leads).find((k) => leads[k] === x.id))
    .filter(Boolean)
    .sort();
const seen = async (key) => {
  await as(key);
  return names((await h.get("leads?limit=100")).body.items);
};
const lead = async (id) => (await h.get("leads/" + id)).body;
const assign = async (leadKey, to, status) => {
  const me = h.state.principal;
  h.state.principal = owner;
  const version = (await lead(leads[leadKey])).version;
  h.state.principal = me;
  return h.post(
    "leads/bulk/assign",
    {
      requestId: randomUUID(),
      items: [{ id: leads[leadKey], version }],
      ownerId: to === null ? null : ids[to],
    },
    status,
  );
};

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  owner.company = { type: "brokerage" };
  await h.db.query(
    "UPDATE platform.companies SET company_type='brokerage' WHERE id=$1",
    [owner.companyId],
  );
  await add("lead", "team_leader", { newTeamName: "North" });
  team = (await h.get("team/hierarchy")).body.teams[0];
  await add("agent", "expert", { teamId: team.id });
  await add("manager", "sales_manager", { managedTeamIds: [team.id] });
  await add("director", "sales_director", {
    managerUserIds: [ids.manager],
  });
  await add("loneLead", "team_leader", { newTeamName: "South" });
  south = (await h.get("team/hierarchy")).body.teams.find(
    (t) => t.name === "South",
  );
  await add("outsider", "senior", { teamId: south.id });
  await add("head", "head_of_sales");
  await add("unlinked", "sales_manager");
  h.state.principal = owner;
  const developer = (
    await h.post("brokerage/developers", {
      requestId: randomUUID(),
      name: "Sight Developer",
    })
  ).body.id;
  const project = (
    await h.post("brokerage/projects", {
      requestId: randomUUID(),
      developerId: developer,
      code: "SIGHT",
      name: "Sight Project",
      location: "Cairo",
      segment: "res",
    })
  ).body.id;
  for (const key of ["lead", "agent", "manager", "outsider", "nobody"]) {
    leads[key] = (
      await h.db.query(
        `INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status) VALUES($1,$2,$3,$4,'res','{"en":"Flat","ar":"Flat"}','manual',$5,'potential') RETURNING id`,
        [
          owner.companyId,
          "L-" + key,
          { en: "Visible " + key, ar: key },
          "+2010000009" + String(++seq).padStart(2, "0"),
          ids[key] ?? null,
        ],
      )
    ).rows[0].id;
    if (ids[key])
      deals[key] = (
        await h.db.query(
          "INSERT INTO tenant.brokerage_deals(company_id,lead_id,agent_id,client_name,client_phone,selling_type,status,approval_status,developer_id,project_id,created_by) VALUES($1,$2,$3,$4,'+201000000002','primary','eoi','approved',$5,$6,$3) RETURNING id",
          [
            owner.companyId,
            leads[key],
            ids[key],
            "Buyer " + key,
            developer,
            project,
          ],
        )
      ).rows[0].id;
    await h.db.query(
      "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source) VALUES($1,$2,$3,$4,$5,'List')",
      [
        owner.companyId,
        key,
        "+2010000008" + String(seq).padStart(2, "0"),
        ids[key] ?? null,
        ids.head,
      ],
    );
  }
});
after(async () => h?.close());
afterEach(() => {
  h.state.principal = owner;
});

test("each rank gets the reach of its place in the hierarchy", async () => {
  const reach = async (key) => {
    const p = await profile(key);
    return [
      p.scope,
      Object.keys(ids)
        .filter((k) => p.teamUserIds?.includes(ids[k]))
        .sort(),
    ];
  };
  assert.deepEqual(await reach("agent"), ["own", []]);
  assert.deepEqual(await reach("lead"), ["team", ["agent", "lead"]]);
  assert.deepEqual(await reach("manager"), [
    "team",
    ["agent", "lead", "manager"],
  ]);
  assert.deepEqual(await reach("director"), [
    "team",
    ["agent", "director", "lead", "manager"],
  ]);
  assert.deepEqual(await reach("loneLead"), ["team", ["loneLead", "outsider"]]);
  assert.deepEqual(await reach("head"), ["company", []]);
  assert.deepEqual(await reach("unlinked"), ["company", []]);
});

test("leads follow the hierarchy, in lists and one by one", async () => {
  assert.deepEqual(await seen("agent"), ["agent"]);
  assert.deepEqual(await seen("lead"), ["agent", "lead"]);
  assert.deepEqual(await seen("manager"), ["agent", "lead", "manager"]);
  assert.deepEqual(await seen("director"), ["agent", "lead", "manager"]);
  assert.deepEqual(await seen("loneLead"), ["outsider"]);
  for (const key of ["head", "unlinked"])
    assert.equal((await seen(key)).length, 5, key);
  await as("lead");
  await h.get("leads/" + leads.agent);
  for (const hidden of ["outsider", "manager", "nobody"])
    await h.get("leads/" + leads[hidden], 404);
  const options = (await h.get("leads/options")).body.owners.map((o) => o.id);
  assert.deepEqual(options.sort(), [ids.agent, ids.lead].sort());
  const filtered = await h.get("leads?ownerId=" + ids.outsider);
  assert.equal(filtered.body.items.length, 0);
  const found = (await h.get("search?q=Visible")).body.items.filter(
    (x) => x.type === "leads",
  );
  assert.deepEqual(names(found), ["agent", "lead"]);
  assert.equal((await h.get("navigation-counts")).body.leads, 2);
});

test("leaders and managers reassign only inside their branch", async () => {
  await as("lead");
  await assign("agent", "outsider", 403);
  await assign("agent", null, 403);
  await assign("outsider", "agent", 404);
  await assign("agent", "lead", 201);
  await assign("agent", "agent", 201);
  await as("manager");
  await assign("lead", "agent", 201);
  await assign("lead", "lead", 201);
  await assign("manager", "loneLead", 403);
  await as("agent");
  await assign("agent", "lead", 403);
});

test("deals, cold calls and tasks follow the same reach", async () => {
  {
    assert.ok(deals.agent, "deal fixtures exist");
    await as("manager");
    const list = (await h.get("brokerage/deals?limit=100")).body.items;
    assert.deepEqual(list.map((d) => d.agentId).sort(), [
      ...[ids.agent, ids.lead, ids.manager].sort(),
    ]);
    await h.get("brokerage/deals/" + deals.agent);
    await h.get("brokerage/deals/" + deals.outsider, 404);
    await h
      .get("brokerage/deals?agentId=" + ids.outsider)
      .expect((r) => assert.equal(r.body.items.length, 0));
  }
  const calls = async (key) => {
    await as(key);
    return (await h.get("cold-calls?status=all&limit=100")).body.items
      .map((x) => x.name)
      .sort();
  };
  assert.deepEqual(await calls("lead"), ["agent", "lead"]);
  assert.deepEqual(await calls("manager"), ["agent", "lead", "manager"]);
  assert.deepEqual(await calls("loneLead"), ["outsider"]);
  await as("manager");
  const task = (assigneeId, status) =>
    h.post(
      "tasks",
      {
        requestId: randomUUID(),
        title: "Follow up",
        priority: "med",
        assigneeId,
      },
      status,
    );
  await task(ids.agent, 201);
  await task(ids.outsider, 403);
  const assignees = (await h.get("tasks/options")).body.assignees.map(
    (a) => a.id,
  );
  assert.ok(!assignees.includes(ids.outsider));
});

test("moving someone changes what their leaders see at once", async () => {
  await h.post("team/hierarchy/" + ids.agent, { teamId: south.id });
  assert.deepEqual(await seen("lead"), ["lead"]);
  assert.deepEqual(await seen("loneLead"), ["agent", "outsider"]);
  h.state.principal = owner;
  await h.post("team/hierarchy/" + ids.manager, { managedTeamIds: [] });
  // The director's manager has no team now, but is still theirs.
  assert.deepEqual(await seen("director"), ["manager"]);
  // The manager has nothing linked any more, so keeps the earlier access.
  assert.equal((await profile("manager")).scope, "company");
});

test("filtering by a person brings everyone under them; picking yourself stays yours", async () => {
  const keyOf = (map, id) => Object.keys(map).find((k) => map[k] === id);
  const by = async (path, key) => {
    const q = path === "deals" ? "agentId=" : "ownerIds=";
    const url = (path === "deals" ? "brokerage/deals" : path) + "?limit=100&" + q + ids[key];
    const items = (await h.get(url)).body.items;
    if (path === "cold-calls") return items.map((x) => x.name).sort();
    return items.map((x) => keyOf(path === "deals" ? deals : leads, x.id)).filter(Boolean).sort();
  };
  h.state.principal = owner;
  // The test above moved people around: put North back together.
  await h.post("team/hierarchy/" + ids.agent, { teamId: team.id });
  await h.post("team/hierarchy/" + ids.manager, { managedTeamIds: [team.id] });
  for (const path of ["leads", "cold-calls", "deals"]) {
    assert.deepEqual(await by(path, "agent"), ["agent"], path);
    assert.deepEqual(await by(path, "lead"), ["agent", "lead"], path);
    assert.deepEqual(await by(path, "manager"), ["agent", "lead", "manager"], path);
    assert.deepEqual(await by(path, "director"), ["agent", "lead", "manager"], path);
    assert.deepEqual(await by(path, "loneLead"), ["outsider"], path);
    assert.deepEqual(await by(path, "head"), ["agent", "lead", "manager", "outsider"], path);
  }
  // A Team Leader's own "Mine" filter is still only theirs.
  await as("lead");
  for (const path of ["leads", "cold-calls", "deals"])
    assert.deepEqual(await by(path, "lead"), ["lead"], path);
  // A leader filtering by a member they can see still gets that member only.
  assert.deepEqual(await by("leads", "agent"), ["agent"]);
});
