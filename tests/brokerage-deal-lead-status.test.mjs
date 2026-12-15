import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tenantHarness } from "./tenant-harness.mjs";

let h, owner, agent, developer, project;
let seq = 0;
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
const lead = async (status = "potential", stage = "contacted") =>
  (
    await h.db.query(
      `INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status,stage) VALUES($1,$2,'{"en":"Lead","ar":"Lead"}',$3,'res','{"en":"Apartment","ar":"Apartment"}','manual',$4,$5,$6) RETURNING id`,
      [
        owner.companyId,
        "L-SYNC-" + ++seq,
        "+2010009" + String(seq).padStart(5, "0"),
        agent.id,
        status,
        stage,
      ],
    )
  ).rows[0].id;
const state = async (id) =>
  (
    await h.db.query(
      "SELECT brokerage_status,stage FROM tenant.leads WHERE id=$1",
      [id],
    )
  ).rows[0];
const is = async (id, status, stage) =>
  assert.deepEqual(await state(id), { brokerage_status: status, stage });
const deal = (leadId, status, more = {}) => ({
  requestId: randomUUID(),
  leadId,
  agentId: agent.id,
  clientName: "Buyer " + ++seq,
  clientPhone: "+201000000002",
  sellingType: "primary",
  status,
  developerId: developer.id,
  projectId: project.id,
  unitValueMinor: "8000000",
  developerCommissionBps: 500,
  details,
  documents: [document],
  ...more,
});
const create = async (leadId, status, as = agent) => {
  h.state.principal = as;
  return (await h.post("brokerage/deals", deal(leadId, status))).body;
};
const update = async (d, status, as = agent, more = {}) => {
  h.state.principal = as;
  return (
    await h.post(`brokerage/deals/${d.id}/update`, {
      ...deal(d.leadId, status, { documents: [], ...more }),
      version: d.version,
    })
  ).body;
};
const decide = async (d, decision) => {
  h.state.principal = owner;
  return (
    await h.post(`brokerage/deals/${d.id}/decision`, {
      requestId: randomUUID(),
      version: d.version,
      decision,
      reason: decision === "rejected" ? "Wrong details" : undefined,
      developerCommissionBps: decision === "approved" ? 500 : undefined,
    })
  ).body;
};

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
      "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,'sync-agent','company_user','Agent','agent@sync.test',$2,'active') RETURNING id",
      [owner.companyId, role],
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
  h.state.principal = owner;
  developer = (
    await h.post("brokerage/developers", {
      requestId: randomUUID(),
      name: "Sync developer",
    })
  ).body;
  project = (
    await h.post("brokerage/projects", {
      requestId: randomUUID(),
      developerId: developer.id,
      code: "SYNCPROJ",
      name: "Sync project",
      location: "Cairo",
      segment: "res",
    })
  ).body;
});
after(async () => h.close());

test("the lead follows EOI, reservation and an approved contract", async () => {
  const id = await lead();
  let d = await create(id, "eoi");
  await is(id, "eoi", "contacted");
  d = await update(d, "reservation");
  await is(id, "reserved", "contacted");
  d = await update(d, "contracted");
  // Waiting for approval keeps the last approved step.
  await is(id, "reserved", "contacted");
  d = await decide(d, "approved");
  await is(id, "closed_deal", "won");
  // A later edit awaiting approval does not reopen the lead.
  d = await update(d, "contracted", agent, { clientName: "Corrected" });
  await is(id, "closed_deal", "won");
  const activities = (
    await h.db.query(
      "SELECT details->>'to' AS value FROM tenant.lead_activities WHERE lead_id=$1 AND kind='lead.status_changed' ORDER BY created_at,id",
      [id],
    )
  ).rows.map((r) => r.value);
  assert.deepEqual(activities.sort(), ["closed_deal", "eoi", "reserved"]);
});

test("rejection falls back, and cancelling every deal restores the earlier status", async () => {
  const id = await lead("hot_case", "viewing");
  let d = await create(id, "reservation");
  d = await update(d, "contracted");
  d = await decide(d, "rejected");
  await is(id, "reserved", "viewing");
  d = await update(d, "cancelled");
  await is(id, "hot_case", "viewing");
  // A new contract that was never approved changes nothing.
  const pending = await create(id, "contracted");
  await is(id, "hot_case", "viewing");
  await decide(pending, "rejected");
  await is(id, "hot_case", "viewing");
});

test("with several deals the most advanced one wins; cancelling a contract reopens the lead", async () => {
  const id = await lead();
  const eoi = await create(id, "eoi");
  let contract = await create(id, "contracted", owner);
  await is(id, "closed_deal", "won");
  await update(eoi, "reservation");
  await is(id, "closed_deal", "won");
  contract = await update(contract, "cancelled", owner);
  await is(id, "reserved", "contacted");
});

test("a status chosen by hand survives cancellation, and moving a deal updates both leads", async () => {
  const first = await lead();
  let d = await create(first, "eoi");
  await h.db.query(
    "UPDATE tenant.leads SET brokerage_status='call_back' WHERE id=$1",
    [first],
  );
  d = await update(d, "cancelled");
  await is(first, "call_back", "contacted");

  const from = await lead("meeting_done", "offer");
  const to = await lead("new_lead", "new");
  const moving = await create(from, "reservation");
  await update({ ...moving, leadId: to }, "reservation", owner);
  await is(from, "meeting_done", "offer");
  await is(to, "reserved", "new");
});

test("the migration applies the same rules to existing deals", async () => {
  const id = await lead();
  await create(id, "reservation");
  // Put the lead back as the old code left it, then replay the backfill.
  await h.db.query(
    "UPDATE tenant.leads SET brokerage_status='potential',pre_deal_status=NULL,pre_deal_stage=NULL WHERE id=$1",
    [id],
  );
  const sql = await readFile(
    new URL(
      "../database/migrations/093_brokerage_deal_lead_status.sql",
      import.meta.url,
    ),
    "utf8",
  );
  await h.db.exec(
    "BEGIN;" + sql.slice(sql.indexOf("-- Apply the same rules")) + "COMMIT;",
  );
  await is(id, "reserved", "contacted");
});
