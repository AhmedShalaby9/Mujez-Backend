import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";

let h, owner, agent, leadId, developer, project, other;
const details = {
  developerSalesperson: "Developer rep",
  developerSalespersonMobile: "+201000000001",
  area: 120,
  finishing: "Finished",
  deliveryYears: 2,
  paymentPlanYears: 6,
  downPaymentPercent: 10,
  expectedContractDate: "2026-12-20",
  reservationPrice: 8000000,
  reservationDate: "2026-11-26",
};
const document = {
  kind: "contract",
  fileName: "contract.pdf",
  mimeType: "application/pdf",
  data: Buffer.from("%PDF-1.4\nexample").toString("base64"),
};
const deal = (extra = {}) => ({
  requestId: randomUUID(),
  leadId,
  agentId: agent.id,
  clientName: "Actual buyer",
  clientPhone: "+201000000002",
  sellingType: "primary",
  status: "contracted",
  developerId: developer.id,
  projectId: project.id,
  unitValueMinor: "8000000",
  developerCommissionBps: 500,
  details,
  documents: [document],
  ...extra,
});

before(async () => {
  h = await tenantHarness();
  owner = { ...h.principals[0], company: { type: "brokerage" } };
  await h.db.query(
    "UPDATE platform.companies SET company_type='brokerage' WHERE id=$1",
    [owner.companyId],
  );
  const role = (
    await h.db.query(
      "INSERT INTO tenant.roles(company_id,key,name,permissions,scope) VALUES($1,'agent','{}',ARRAY['leads.read','leads.manage'],'own') RETURNING id",
      [owner.companyId],
    )
  ).rows[0].id;
  const id = (
    await h.db.query(
      "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,$2,'company_user','Agent','agent@deals.test',$3,'active') RETURNING id",
      [owner.companyId, "deal-agent", role],
    )
  ).rows[0].id;
  agent = {
    ...owner,
    id,
    pool: "company_user",
    role: "agent",
    scope: "own",
    permissions: ["leads.read", "leads.manage"],
    name: "Agent",
  };
  other = (
    await h.db.query(
      "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,$2,'company_user','Other','other@deals.test',$3,'active') RETURNING id",
      [owner.companyId, "deal-other", role],
    )
  ).rows[0].id;
  leadId = (
    await h.db.query(
      'INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status) VALUES($1,\'L-DEAL\',\'{"en":"Lead","ar":"Lead"}\',\'+201000000003\',\'res\',\'{"en":"Apartment","ar":"Apartment"}\',\'manual\',$2,\'potential\') RETURNING id',
      [owner.companyId, id],
    )
  ).rows[0].id;
  h.state.principal = owner;
  developer = (
    await h.post("brokerage/developers", {
      requestId: randomUUID(),
      name: "Developer A",
    })
  ).body;
  project = (
    await h.post("brokerage/projects", {
      requestId: randomUUID(),
      developerId: developer.id,
      code: "DEALPROJ",
      name: "Project A",
      location: "Cairo",
      segment: "res",
    })
  ).body;
});
after(async () => h.close());

let n = 0;
async function coldCall(extra = {}) {
  const o = {
    owner: agent.id,
    pipeline: "potential",
    phone: `+2010555${String(++n).padStart(5, "0")}`,
    ...extra,
  };
  return (
    await h.db.query(
      "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source,pipeline_status) VALUES($1,$2,$3,$4,$4,'Test',$5) RETURNING id,phone",
      [owner.companyId, `Cold ${n}`, o.phone, o.owner, o.pipeline],
    )
  ).rows[0];
}
const row = async (sql, args) => (await h.db.query(sql, args)).rows[0];

test("deal client picker lists Pipeline cold calls that are not lost", async () => {
  const open = await coldCall();
  const lost = await coldCall({ pipeline: "non_potential" });
  const notOnPipeline = await coldCall({ pipeline: null });
  const others = await coldCall({ owner: other });
  h.state.principal = agent;
  const options = (await h.get("brokerage/deals/options")).body.leads;
  const found = await h.get("brokerage/deals/leads?search=Cold");
  for (const list of [options, found.body]) {
    const ids = list.filter((x) => x.kind === "cold_call").map((x) => x.id);
    assert.ok(ids.includes(open.id));
    for (const x of [lost, notOnPipeline, others])
      assert.ok(!ids.includes(x.id));
    assert.ok(
      list
        .filter((x) => x.kind === "lead")
        .every((x) => x.ownerId === agent.id),
    );
  }
});

test("a deal from a cold call turns it into a lead silently and marks it", async () => {
  const cc = await coldCall();
  // A task about the cold call moves to the new lead.
  const task = await row(
    "INSERT INTO tenant.tasks(company_id,public_id,title,cold_call_id,assignee_id,due_date,priority) VALUES($1,'T-CCDEAL','{\"en\":\"Call back\",\"ar\":\"Call back\"}',$2,$3,current_date,'med') RETURNING id",
    [owner.companyId, cc.id, agent.id],
  );
  h.state.principal = agent;
  const created = (
    await h.post(
      "brokerage/deals",
      deal({ leadId: undefined, coldCallId: cc.id, status: "eoi" }),
    )
  ).body;
  const lead = await row(
    "SELECT * FROM tenant.leads WHERE company_id=$1 AND id=$2",
    [owner.companyId, created.leadId],
  );
  assert.equal(lead.was_cold_call, true);
  assert.equal(lead.from_cold_call_id, cc.id);
  assert.ok(lead.converted_from_cold_call_at);
  assert.equal(lead.owner_user_id, agent.id);
  assert.equal(lead.phone, cc.phone);
  assert.equal(lead.brokerage_status, "eoi");
  assert.equal(lead.pre_deal_status, "potential");
  const after = await row(
    "SELECT * FROM tenant.cold_calls WHERE company_id=$1 AND id=$2",
    [owner.companyId, cc.id],
  );
  assert.equal(after.lead_id, lead.id);
  assert.equal(after.pipeline_status, null);
  const moved = await row(
    "SELECT lead_id,cold_call_id FROM tenant.tasks WHERE company_id=$1 AND id=$2",
    [owner.companyId, task.id],
  );
  assert.deepEqual(moved, { lead_id: lead.id, cold_call_id: null });
  assert.ok(after.converted_at);
  const act = await row(
    "SELECT details FROM tenant.cold_call_activities WHERE company_id=$1 AND cold_call_id=$2 AND kind='converted'",
    [owner.companyId, cc.id],
  );
  assert.equal(act.details.pipelineStatus, "potential");
  assert.equal(act.details.reason, "deal");
  const told = (
    await h.db.query(
      "SELECT n.kind FROM tenant.notifications n JOIN tenant.outbox_events e ON e.company_id=n.company_id AND e.id=n.event_id WHERE n.company_id=$1 AND e.aggregate_id=$2 AND e.kind='lead.created'",
      [owner.companyId, lead.id],
    )
  ).rows;
  assert.deepEqual(told, []);
  h.state.principal = owner;
  const shown = (await h.get(`leads/${lead.id}`)).body;
  assert.equal(shown.wasColdCall, true);
  assert.equal(shown.fromColdCallId, cc.id);
  // Already a lead: no second conversion.
  h.state.principal = agent;
  await h.post(
    "brokerage/deals",
    deal({ leadId: undefined, coldCallId: cc.id, status: "eoi" }),
    400,
  );
});

test("a deal that fails to save leaves the cold call as it was", async () => {
  const cc = await coldCall();
  h.state.principal = agent;
  await h.post(
    "brokerage/deals",
    deal({
      leadId: undefined,
      coldCallId: cc.id,
      status: "eoi",
      projectId: randomUUID(),
    }),
    400,
  );
  const same = await row(
    "SELECT lead_id,pipeline_status FROM tenant.cold_calls WHERE company_id=$1 AND id=$2",
    [owner.companyId, cc.id],
  );
  assert.equal(same.lead_id, null);
  assert.equal(same.pipeline_status, "potential");
  assert.equal(
    (
      await row(
        "SELECT count(*)::int n FROM tenant.leads WHERE company_id=$1 AND phone=$2",
        [owner.companyId, cc.phone],
      )
    ).n,
    0,
  );
});

test("cold call deals: only open Pipeline cold calls the user can see", async () => {
  h.state.principal = agent;
  const lost = await coldCall({ pipeline: "wrong_number" });
  const off = await coldCall({ pipeline: null });
  const others = await coldCall({ owner: other });
  await h.post(
    "brokerage/deals",
    deal({ leadId: undefined, coldCallId: lost.id, status: "eoi" }),
    400,
  );
  await h.post(
    "brokerage/deals",
    deal({ leadId: undefined, coldCallId: off.id, status: "eoi" }),
    400,
  );
  await h.post(
    "brokerage/deals",
    deal({ leadId: undefined, coldCallId: others.id, status: "eoi" }),
    403,
  );
  await h.post(
    "brokerage/deals",
    deal({ leadId: undefined, coldCallId: randomUUID(), status: "eoi" }),
    400,
  );
  const cc = await coldCall();
  await h.post(
    "brokerage/deals",
    deal({ coldCallId: cc.id, status: "eoi" }),
    400,
  );
  await h.post(
    "brokerage/deals",
    deal({ leadId: undefined, status: "eoi" }),
    400,
  );
});

test("a cold call whose phone already has a lead goes on that lead", async () => {
  const cc = await coldCall();
  const existing = (
    await h.db.query(
      'INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status) VALUES($1,\'L-SAME\',\'{"en":"Same","ar":"Same"}\',$2,\'res\',\'{"en":"x","ar":"x"}\',\'manual\',$3,\'potential\') RETURNING id',
      [owner.companyId, cc.phone, agent.id],
    )
  ).rows[0].id;
  h.state.principal = agent;
  // The picker says so before saving.
  const listed = (await h.get("brokerage/deals/options")).body.leads.find(
    (x) => x.id === cc.id,
  );
  assert.deepEqual(listed.existingLead, { id: existing, name: "Same" });
  // A lead the user can't see is not named; saving makes a new one then.
  const hidden = await coldCall();
  await h.db.query(
    'INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status) VALUES($1,\'L-HIDDEN\',\'{"en":"Hidden","ar":"Hidden"}\',$2,\'res\',\'{"en":"x","ar":"x"}\',\'manual\',$3,\'potential\')',
    [owner.companyId, hidden.phone, other],
  );
  assert.equal(
    (await h.get("brokerage/deals/options")).body.leads.find(
      (x) => x.id === hidden.id,
    ).existingLead,
    null,
  );
  const created = (
    await h.post(
      "brokerage/deals",
      deal({ leadId: undefined, coldCallId: cc.id, status: "eoi" }),
    )
  ).body;
  assert.equal(created.leadId, existing);
  assert.equal(
    (
      await row(
        "SELECT count(*)::int n FROM tenant.leads WHERE company_id=$1 AND phone=$2",
        [owner.companyId, cc.phone],
      )
    ).n,
    1,
  );
  assert.equal(
    (
      await row(
        "SELECT lead_id FROM tenant.cold_calls WHERE company_id=$1 AND id=$2",
        [owner.companyId, cc.id],
      )
    ).lead_id,
    existing,
  );
});
