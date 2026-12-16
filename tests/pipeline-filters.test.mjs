import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";

// Pipeline list filters, on leads and on the cold calls placed on the board.
let h, owner, other, team, project, ids;
const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
const shift = (days) => {
  const d = new Date(today() + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
let seq = 0;
async function lead(more = {}) {
  const id = randomUUID();
  const at = more.createdDaysAgo ?? 0;
  await h.db.query(
    `INSERT INTO tenant.leads(id,company_id,public_id,name,phone,segment,want,source,owner_user_id,budget_minor,project_id,brokerage_status,created_at,stage_changed_at,assigned_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now()-make_interval(days=>$13::int),now()-make_interval(days=>$13::int),now())`,
    [
      id,
      owner.companyId,
      "L-PF" + ++seq,
      { en: more.name ?? "Lead " + seq, ar: more.name ?? "Lead " + seq },
      "+20100000" + String(1000 + seq),
      more.segment ?? "res",
      { en: more.want ?? "Apartment in Zayed", ar: "" },
      more.source ?? "manual",
      more.ownerId === undefined ? owner.id : more.ownerId,
      more.budget ?? null,
      more.projectId ?? null,
      more.status ?? "new_lead",
      at,
    ],
  );
  return id;
}
async function coldCall(more = {}) {
  const id = randomUUID();
  const n = ++seq;
  await h.db.query(
    `INSERT INTO tenant.cold_calls(id,company_id,name,phone,owner_user_id,created_by,source,project,pipeline_status,follow_up_at,created_at,updated_at,last_called_at)
     VALUES($1,$2,$3,$4,$5,$2::uuid::text::uuid,$6,$7,$8,$9,now()-make_interval(days=>$10::int),now()-make_interval(days=>$10::int),now()-make_interval(days=>$10::int))`.replace(
      "$2::uuid::text::uuid",
      "$11",
    ),
    [
      id,
      owner.companyId,
      more.name ?? "Contact " + n,
      "+20111000" + String(1000 + n),
      more.ownerId === undefined ? owner.id : more.ownerId,
      more.source ?? "Expo",
      more.project ?? "",
      more.status ?? "potential",
      more.followUp ?? null,
      more.idleDays ?? 0,
      owner.id,
    ],
  );
  return "cc:" + id;
}
const board = async (query = "") =>
  (await h.get("pipeline?limit=100" + (query ? "&" + query : ""))).body.items.map((x) => x.id);

before(async () => {
  h = await tenantHarness();
  [owner, other] = h.principals;
  owner.company = { type: "brokerage" };
  owner.permissions.push("pipeline.read");
  await h.db.query("UPDATE platform.companies SET company_type='brokerage' WHERE id=$1", [owner.companyId]);
  h.state.principal = owner;
  project = (
    await h.db.query(
      `INSERT INTO tenant.projects(company_id,code,name,developer,location,segment) VALUES($1,'MV','{"en":"Mountain View","ar":"ماونتن فيو"}','{"en":"MV","ar":"MV"}','{"en":"Cairo","ar":"القاهرة"}','res') RETURNING id`,
      [owner.companyId],
    )
  ).rows[0].id;
  // A second salesperson, in a team.
  const role = (
    await h.db.query(
      "INSERT INTO tenant.roles(company_id,key,name,permissions,scope) VALUES($1,'agent_pf','{}',ARRAY['leads.read','pipeline.read'],'own') RETURNING id",
      [owner.companyId],
    )
  ).rows[0].id;
  const agent = (
    await h.db.query(
      "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,'pf-agent','company_user','Sara','sara@pf.test',$2,'active') RETURNING id",
      [owner.companyId, role],
    )
  ).rows[0].id;
  team = (
    await h.db.query(
      "INSERT INTO tenant.teams(company_id,name,lead_user_id) VALUES($1,'North',$2) RETURNING id",
      [owner.companyId, owner.id],
    )
  ).rows[0].id;
  await h.db.query("UPDATE tenant.users SET team_id=$2 WHERE id=$1", [agent, team]);

  ids = {
    mine: await lead({ name: "Mine" }),
    saras: await lead({ name: "Saras", ownerId: agent, source: "social" }),
    project: await lead({ projectId: project, want: "Villa in Mountain View" }),
    old: await lead({ createdDaysAgo: 20 }),
    rich: await lead({ budget: "500000000" }),
    com: await lead({ segment: "com", want: "Office space" }),
    hot: await lead({ status: "hot_case" }),
    ccMine: await coldCall({ name: "Cold mine", source: "Saada", project: "Mountain View" }),
    ccSara: await coldCall({ name: "Cold sara", ownerId: agent }),
    ccIdle: await coldCall({ idleDays: 10, followUp: new Date(Date.now() - 86400000) }),
  };
  ids.sara = agent;
  // A follow-up task due yesterday on one lead; a deal on another.
  await h.db.query(
    `INSERT INTO tenant.tasks(company_id,public_id,title,lead_id,assignee_id,due_date,priority,status,created_by) VALUES($1,'T-PF1','{"en":"Call back","ar":"اتصال"}',$2,$3,$4,'med','open',$3)`,
    [owner.companyId, ids.mine, owner.id, shift(-1)],
  );
  await h.db.query(
    `INSERT INTO tenant.opportunities(company_id,public_id,lead_id,title,deal_type,value_minor,owner_user_id) VALUES($1,'O-PF1',$2,'{"en":"Deal","ar":"صفقة"}','sale',100000000,$3)`,
    [owner.companyId, ids.rich, owner.id],
  ).catch(() => {});
});
after(() => h?.close());

test("salesperson, team and unassigned narrow leads and board cold calls alike", async () => {
  const bySara = await board("ownerId=" + ids.sara);
  assert.deepEqual(bySara.sort(), [ids.saras, ids.ccSara].sort());
  const byTeam = await board("teamId=" + team);
  assert.ok(byTeam.includes(ids.saras) && byTeam.includes(ids.mine) && byTeam.includes(ids.ccSara));
});

test("project, source, created date and unit type", async () => {
  const byProject = await board("projectId=" + project);
  // The lead linked to the project, and the cold call whose typed project matches its name.
  assert.deepEqual(byProject.sort(), [ids.project, ids.ccMine].sort());
  assert.deepEqual(await board("source=social"), [ids.saras]);
  assert.deepEqual(await board("source=Saada"), [ids.ccMine]);
  const recent = await board("createdFrom=" + shift(-5));
  assert.equal(recent.includes(ids.old), false);
  assert.equal(recent.includes(ids.ccIdle), false);
  assert.deepEqual(await board("createdTo=" + shift(-15)), [ids.old]);
  // Unit type is matched in what the client wants; cold calls have none.
  assert.deepEqual((await board("unitType=Villa")).sort(), [ids.project].sort());
});

test("idle days and follow-ups due", async () => {
  const idle = await board("idleDays=7");
  assert.ok(idle.includes(ids.old) && idle.includes(ids.ccIdle));
  assert.equal(idle.includes(ids.mine), false);
  const due = await board("followUp=due");
  assert.ok(due.includes(ids.mine) && due.includes(ids.ccIdle));
  assert.equal(due.includes(ids.saras), false);
  assert.ok((await board("followUp=overdue")).includes(ids.mine));
});

test("lead-only filters (budget, segment, status, deal) leave cold calls out", async () => {
  assert.deepEqual(await board("budgetMinMinor=400000000"), [ids.rich]);
  assert.deepEqual(await board("segment=com"), [ids.com]);
  const hot = await board("leadStatus=hot_case");
  assert.deepEqual(hot, [ids.hot]);
  const withDeal = await board("hasDeal=true");
  assert.equal(withDeal.some((x) => x.startsWith("cc:")), false);
  const noDeal = await board("hasDeal=false");
  assert.ok(noDeal.includes(ids.mine));
});

test("filter options list the people, teams, projects, sources and campaigns to choose from", async () => {
  const o = (await h.get("pipeline/filter-options")).body;
  assert.ok(o.owners.some((x) => x.id === ids.sara));
  assert.ok(o.teams.some((x) => x.id === team));
  assert.ok(o.projects.some((x) => x.id === project));
  assert.ok(["social", "Saada", "Expo", "manual"].every((s) => o.sources.includes(s)));
  assert.ok(Array.isArray(o.campaigns));
  assert.ok(o.unitTypes.includes("Villa"));
  // Bad values are refused.
  await h.get("pipeline?idleDays=0", 400);
  await h.get("pipeline?followUp=soon", 400);
  await h.get("pipeline?createdFrom=yesterday", 400);
});

test("several salespeople, statuses, sources and projects at once", async () => {
  const two = await board(`ownerIds=${owner.id},${ids.sara}&leadStatuses=hot_case,potential`);
  // hot lead (mine) + cold calls on "potential" (mine and Sara's), not Mine (new_lead).
  assert.ok(two.includes(ids.hot) && two.includes(ids.ccSara) && two.includes(ids.ccMine));
  assert.equal(two.includes(ids.mine), false);
  const sources = await board("sources=social,Saada");
  assert.deepEqual(sources.sort(), [ids.saras, ids.ccMine].sort());
  const units = await board("unitTypes=Villa,Apartment");
  assert.ok(units.includes(ids.project) && units.includes(ids.mine));
  await h.get("pipeline?leadStatuses=nope", 400);
  await h.get("pipeline?ownerIds=not-a-uuid", 400);
});

test("follow-up today, this week and none; each item says when it was last active and its next follow-up", async () => {
  // A task due today on the hot lead.
  await h.db.query(
    `INSERT INTO tenant.tasks(company_id,public_id,title,lead_id,assignee_id,due_date,priority,status,created_by) VALUES($1,'T-PF2','{"en":"Visit","ar":"زيارة"}',$2,$3,$4,'med','open',$3)`,
    [owner.companyId, ids.hot, owner.id, today()],
  );
  assert.deepEqual(await board("followUp=today"), [ids.hot]);
  const week = await board("followUp=week");
  assert.ok(week.includes(ids.hot));
  assert.equal(week.includes(ids.mine), false); // due yesterday
  const none = await board("followUp=none");
  assert.equal(none.includes(ids.mine) || none.includes(ids.hot) || none.includes(ids.ccIdle), false);
  assert.ok(none.includes(ids.saras) && none.includes(ids.ccMine));

  const items = (await h.get("pipeline?limit=100")).body.items;
  const mine = items.find((x) => x.id === ids.mine);
  assert.equal(mine.followUpOn, shift(-1));
  assert.ok(mine.lastActivityAt);
  assert.equal(mine.archived, false);
  const idle = items.find((x) => x.id === ids.ccIdle);
  assert.equal(idle.followUpOn, shift(-1));
  assert.ok(Date.now() - Date.parse(idle.lastActivityAt) > 9 * 86400000);
});

test("leads only or cold calls only", async () => {
  const cold = await board("kind=cold_call");
  assert.ok(cold.length && cold.every((x) => x.startsWith("cc:")));
  const leads = await board("kind=lead");
  assert.ok(leads.length && leads.every((x) => !x.startsWith("cc:")));
  const r = (await h.get("pipeline?kind=cold_call&limit=1")).body;
  assert.equal(r.total, cold.length);
});
