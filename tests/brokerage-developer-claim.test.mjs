import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
let h, owner, agent, leadId;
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
const today = new Date().toLocaleDateString("en-CA", {
  timeZone: "Africa/Cairo",
});
let developer, project;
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
      "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,$2,'company_user','Agent','agent@claim.test',$3,'active') RETURNING id",
      [owner.companyId, "claim-agent", role],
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
  leadId = (
    await h.db.query(
      'INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status) VALUES($1,\'L-CLAIM\',\'{"en":"Lead","ar":"Lead"}\',\'+201000000003\',\'res\',\'{"en":"Apartment","ar":"Apartment"}\',\'manual\',$2,\'potential\') RETURNING id',
      [owner.companyId, id],
    )
  ).rows[0].id;
  h.state.principal = owner;
  developer = (
    await h.post("brokerage/developers", {
      requestId: randomUUID(),
      name: "Claim Developer",
    })
  ).body;
  project = (
    await h.post("brokerage/projects", {
      requestId: randomUUID(),
      developerId: developer.id,
      code: "CLAIMPROJ",
      name: "Claim Project",
      location: "Cairo",
      segment: "res",
    })
  ).body;
});
after(async () => h.close());

async function approvedDeal(clientPhone, bps = 500) {
  h.state.principal = agent;
  const created = (
    await h.post("brokerage/deals", {
      requestId: randomUUID(),
      leadId,
      agentId: agent.id,
      clientName: "Buyer",
      clientPhone,
      sellingType: "primary",
      status: "contracted",
      developerId: developer.id,
      projectId: project.id,
      unitValueMinor: "500000000",
      developerCommissionBps: 500,
      details,
      documents: [document],
    })
  ).body;
  h.state.principal = owner;
  return (
    await h.post(`brokerage/deals/${created.id}/decision`, {
      requestId: randomUUID(),
      version: 0,
      decision: "approved",
      developerCommissionBps: bps,
    })
  ).body;
}

test("the developer's claim posts automatically once Finance is configured and an agreement exists, and never blocks approval otherwise", async () => {
  // Finance isn't even set up yet: approval still succeeds, no claim.
  const beforeFinance = await approvedDeal("+201000000010");
  assert.equal(beforeFinance.approvalStatus, "approved");
  assert.equal(beforeFinance.developerClaimObligationId, null);

  h.state.principal = owner;
  await h.post("accounting/setup", {
    requestId: randomUUID(),
    year: Number(today.slice(0, 4)),
  });

  // Finance is set up and this developer has no agreement: the percentage
  // entered at approval (3%) books the claim on its own.
  const noAgreement = await approvedDeal("+201000000011", 300);
  assert.equal(noAgreement.approvalStatus, "approved");
  assert.equal(noAgreement.developerCommissionBps, 300);
  assert.equal(noAgreement.financeNote, null);
  assert.ok(noAgreement.developerClaimObligationId);
  assert.equal(
    (
      await h.db.query(
        "SELECT net_minor::text AS n,due_date::text AS due FROM tenant.fin_obligations WHERE company_id=$1 AND id=$2",
        [owner.companyId, noAgreement.developerClaimObligationId],
      )
    ).rows[0].n,
    // 5,000,000 EGP at 3% = 150,000 EGP.
    "15000000",
  );

  // The first deal above auto-created a Finance party for this developer
  // (reference_id-linked); find it and give it an agreement.
  const party = (
    await h.db.query(
      "SELECT id FROM tenant.fin_parties WHERE company_id=$1 AND kind='developer' AND reference_id=$2",
      [owner.companyId, developer.id],
    )
  ).rows[0];
  assert.ok(party);
  await h.post("accounting/agreements", {
    requestId: randomUUID(),
    name: "Claim test agreement",
    developerId: party.id,
    mode: "percent",
    rateBps: 500,
    agentBps: 0,
    leadBps: 0,
    dueDays: 30,
  });

  const withAgreement = await approvedDeal("+201000000012");
  assert.ok(withAgreement.developerClaimObligationId);
  const obligation = (
    await h.db.query(
      "SELECT kind,party_id,net_minor::text AS net_minor,status FROM tenant.fin_obligations WHERE company_id=$1 AND id=$2",
      [owner.companyId, withAgreement.developerClaimObligationId],
    )
  ).rows[0];
  assert.equal(obligation.kind, "developer_claim");
  assert.equal(obligation.party_id, party.id);
  // 5,000,000 EGP (500000000 minor) at 5% (500 bps) = 250,000 EGP = 25,000,000 minor.
  assert.equal(obligation.net_minor, "25000000");
  assert.equal(obligation.status, "posted");

  // Re-saving the already-approved deal does not post a second claim.
  const reApproved = (
    await h.post(`brokerage/deals/${withAgreement.id}/update`, {
      requestId: randomUUID(),
      version: withAgreement.version,
      leadId,
      agentId: agent.id,
      clientName: "Buyer renamed",
      clientPhone: "+201000000012",
      sellingType: "primary",
      status: "contracted",
      developerId: developer.id,
      projectId: project.id,
      unitValueMinor: "500000000",
      developerCommissionBps: 500,
      details,
    })
  ).body;
  assert.equal(
    reApproved.developerClaimObligationId,
    withAgreement.developerClaimObligationId,
  );
  const count = (
    await h.db.query(
      "SELECT count(*)::int AS n FROM tenant.fin_obligations WHERE company_id=$1 AND kind='developer_claim'",
      [owner.companyId],
    )
  ).rows[0].n;
  assert.equal(count, 2);
});

test("migration 131 re-states a claim whose deal was edited after contract, and leaves the rest alone", async () => {
  const { readFile } = await import("node:fs/promises");
  const edited = await approvedDeal("+201000000090", 500);
  const kept = await approvedDeal("+201000000091", 500);
  assert.ok(edited.developerClaimObligationId && kept.developerClaimObligationId);
  // What production has: the unit value changed after the claim was booked.
  await h.db.query(
    "UPDATE tenant.brokerage_deals SET unit_value_minor=2950900000 WHERE company_id=$1 AND id=$2",
    [owner.companyId, edited.id],
  );
  const claim = async (id) =>
    (
      await h.db.query(
        `SELECT o.net_minor::text AS net,o.tax_minor::text AS tax,o.total_minor::text AS total,o.code,
           (SELECT json_object_agg(a.system_key,l.debit_minor+l.credit_minor) FROM tenant.fin_journal_lines l JOIN tenant.fin_accounts a ON a.company_id=l.company_id AND a.id=l.account_id WHERE l.company_id=o.company_id AND l.journal_id=o.journal_id) AS lines
         FROM tenant.fin_obligations o WHERE o.company_id=$1 AND o.id=$2`,
        [owner.companyId, id],
      )
    ).rows[0];
  const before = await claim(edited.developerClaimObligationId),
    keptBefore = await claim(kept.developerClaimObligationId);
  assert.equal(before.net, "25000000");
  const sql = await readFile(
    new URL("../database/migrations/131_recalc_developer_claims.sql", import.meta.url),
    "utf8",
  );
  await h.db.exec("BEGIN;\n" + sql + "\nCOMMIT;");
  const after = await claim(edited.developerClaimObligationId);
  // 29,509,000 EGP at 5% = 1,475,450 EGP; VAT stays at the claim's own rate.
  assert.equal(after.net, "147545000");
  assert.equal(after.total, String(147545000n + BigInt(after.tax)));
  assert.equal(after.code, before.code);
  assert.equal(String(after.lines.developer_ar), after.total);
  assert.equal(String(after.lines.commission_revenue), after.net);
  assert.deepEqual(await claim(kept.developerClaimObligationId), keptBefore);
  const ev = (
    await h.db.query(
      "SELECT details FROM tenant.fin_events WHERE company_id=$1 AND entity_id=$2 AND kind='obligation.recalculated'",
      [owner.companyId, edited.developerClaimObligationId],
    )
  ).rows;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].details.oldNetMinor, "25000000");
  // Posted lines are locked again afterwards, and a second run changes nothing.
  await assert.rejects(
    h.db.query("UPDATE tenant.fin_journal_lines SET memo='x' WHERE company_id=$1", [owner.companyId]),
    /immutable/,
  );
  await h.db.exec("BEGIN;\n" + sql + "\nCOMMIT;");
  assert.deepEqual(await claim(edited.developerClaimObligationId), after);
});
