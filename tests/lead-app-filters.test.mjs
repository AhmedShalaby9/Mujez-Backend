import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";

// The app's leads filters: quick-chip counts, status counts, sources,
// search by project name, and the options with counts.
let h, owner, agent, project, ids;
const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(
    new Date(),
  );
const shift = (days) => {
  const d = new Date(today() + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
let seq = 0;
async function lead(more = {}) {
  const id = randomUUID();
  const at = more.daysAgo ?? 0;
  await h.db.query(
    `INSERT INTO tenant.leads(id,company_id,public_id,name,phone,segment,want,source,owner_user_id,project_id,brokerage_status,created_at,stage_changed_at,assigned_at)
     VALUES($1,$2,$3,$4,$5,'res',$6,$7,$8,$9,$10,now()-make_interval(days=>$11::int),now()-make_interval(days=>$11::int),now())`,
    [
      id,
      owner.companyId,
      "L-AF" + ++seq,
      { en: more.name ?? "Lead " + seq, ar: "" },
      "+20109000" + String(1000 + seq),
      { en: "Apartment", ar: "" },
      more.source ?? "manual",
      more.ownerId === undefined ? owner.id : more.ownerId,
      more.projectId ?? null,
      more.status ?? "new_lead",
      at,
    ],
  );
  return id;
}
const get = async (query) => (await h.get("leads?limit=100&" + query)).body;

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.company = { type: "brokerage" };
  await h.db.query(
    "UPDATE platform.companies SET company_type='brokerage' WHERE id=$1",
    [owner.companyId],
  );
  h.state.principal = owner;
  project = (
    await h.db.query(
      `INSERT INTO tenant.projects(company_id,code,name,developer,location,segment) VALUES($1,'MV','{"en":"Mountain View","ar":"ماونتن فيو"}','{"en":"MV","ar":"MV"}','{"en":"Cairo","ar":"القاهرة"}','res') RETURNING id`,
      [owner.companyId],
    )
  ).rows[0].id;
  const role = (
    await h.db.query(
      "INSERT INTO tenant.roles(company_id,key,name,permissions,scope) VALUES($1,'agent_af','{}',ARRAY['leads.read'],'own') RETURNING id",
      [owner.companyId],
    )
  ).rows[0].id;
  agent = (
    await h.db.query(
      "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,'af-agent','company_user','Sara','sara@af.test',$2,'active') RETURNING id",
      [owner.companyId, role],
    )
  ).rows[0].id;
  ids = {
    newMine: await lead(),
    hotMine: await lead({ status: "hot_case", source: "social" }),
    newSara: await lead({
      ownerId: agent,
      projectId: project,
      source: "referral",
    }),
    idleSara: await lead({ ownerId: agent, status: "potential", daysAgo: 10 }),
  };
  await h.db.query(
    `INSERT INTO tenant.tasks(company_id,public_id,title,lead_id,assignee_id,due_date,priority,status,created_by) VALUES($1,'T-AF1','{"en":"Call","ar":"اتصال"}',$2,$3,$4,'med','open',$3),($1,'T-AF2','{"en":"Call","ar":"اتصال"}',$5,$3,$6,'med','open',$3)`,
    [owner.companyId, ids.hotMine, owner.id, shift(-1), ids.newSara, today()],
  );
});
after(() => h?.close());

test("counts are only returned when asked for", async () => {
  const r = await get("");
  assert.equal(r.total, 4);
  assert.equal(r.shortcuts, undefined);
  assert.equal(r.statusCounts, undefined);
});

test("quick chips count with the other filters kept and their own swapped in", async () => {
  const r = await get("counts=true");
  assert.deepEqual(r.shortcuts, {
    newLeads: 2,
    overdue: 1,
    today: 1,
    idle: 1,
    mine: 2,
  });
  const counts = Object.fromEntries(r.statusCounts.map((x) => [x.status, x.n]));
  assert.deepEqual(counts, { new_lead: 2, hot_case: 1, potential: 1 });
  // A status filter does not narrow the status list, but narrows the other chips.
  const hot = await get("counts=true&leadStatuses=hot_case");
  assert.equal(hot.total, 1);
  assert.equal(hot.statusCounts.length, 3);
  assert.deepEqual(hot.shortcuts, {
    newLeads: 2,
    overdue: 1,
    today: 0,
    idle: 0,
    mine: 1,
  });
  // The "mine" chip swaps the salesperson filter for the caller.
  const sara = await get("counts=true&ownerIds=" + agent);
  assert.equal(sara.total, 2);
  assert.equal(sara.shortcuts.mine, 2);
  assert.equal(sara.shortcuts.newLeads, 1);
});

test("several sources at once", async () => {
  const two = await get("sources=social,referral");
  assert.deepEqual(
    two.items.map((l) => l.id).sort(),
    [ids.hotMine, ids.newSara].sort(),
  );
});

test("search finds leads by their project name", async () => {
  const r = await get("q=mountain");
  assert.deepEqual(
    r.items.map((l) => l.id),
    [ids.newSara],
  );
  assert.deepEqual(
    (await get("q=" + encodeURIComponent("ماونتن"))).items.map((l) => l.id),
    [ids.newSara],
  );
});

test("options list projects and sources with lead counts", async () => {
  const o = (await h.get("leads/options")).body;
  assert.deepEqual(
    o.projects.map((p) => [p.id, p.n]),
    [[project, 1]],
  );
  const src = Object.fromEntries(o.sources.map((s) => [s.source, s.n]));
  assert.deepEqual(src, { manual: 2, social: 1, referral: 1 });
});
