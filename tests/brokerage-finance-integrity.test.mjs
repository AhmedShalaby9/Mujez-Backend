import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
let h, owner, admin, agent, leadId, developer, project;
let phone = 30;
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
before(async () => {
  h = await tenantHarness();
  owner = { ...h.principals[0], company: { type: "brokerage" } };
  await h.db.query(
    "UPDATE platform.companies SET company_type='brokerage' WHERE id=$1",
    [owner.companyId],
  );
  async function makeUser(key, permissions, roleName, scope) {
    const role = (
      await h.db.query(
        "INSERT INTO tenant.roles(company_id,key,name,permissions,scope) VALUES($1,$2,'{}',$3,$4) RETURNING id",
        [owner.companyId, key, permissions, scope],
      )
    ).rows[0].id;
    const id = (
      await h.db.query(
        "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,$2,'company_user',$3,$4,$5,'active') RETURNING id",
        [owner.companyId, "bfi-" + key, roleName, key + "@bfi.test", role],
      )
    ).rows[0].id;
    return {
      ...owner,
      id,
      pool: "company_user",
      role: key,
      roles: [key],
      scope,
      permissions,
      name: roleName,
    };
  }
  agent = await makeUser(
    "agent",
    ["leads.read", "leads.manage"],
    "Agent Ali",
    "own",
  );
  admin = await makeUser(
    "sales_admin",
    ["leads.read", "leads.manage"],
    "Sales Admin",
    "company",
  );
  leadId = (
    await h.db.query(
      'INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status) VALUES($1,\'L-BFI\',\'{"en":"Lead","ar":"Lead"}\',\'+201000000099\',\'res\',\'{"en":"Apartment","ar":"Apartment"}\',\'manual\',$2,\'potential\') RETURNING id',
      [owner.companyId, agent.id],
    )
  ).rows[0].id;
  h.state.principal = owner;
  developer = (
    await h.post("brokerage/developers", {
      requestId: randomUUID(),
      name: "Integrity Developer",
    })
  ).body;
  project = (
    await h.post("brokerage/projects", {
      requestId: randomUUID(),
      developerId: developer.id,
      code: "BFIPROJ",
      name: "Integrity Project",
      location: "Cairo",
      segment: "res",
    })
  ).body;
});
after(async () => h.close());
const body = (status, extra = {}) => ({
  leadId,
  agentId: agent.id,
  clientName: "Buyer",
  clientPhone: "+2010000000" + String(phone++).padStart(2, "0"),
  sellingType: "primary",
  status,
  developerId: developer.id,
  projectId: project.id,
  unitValueMinor: "500000000",
  developerCommissionBps: 500,
  details,
  documents:
    status === "contracted"
      ? [document]
      : status === "cancelled"
        ? []
        : [{ ...document, kind: status }],
  ...extra,
});
async function approvedContract() {
  h.state.principal = agent;
  const created = (
    await h.post("brokerage/deals", {
      requestId: randomUUID(),
      ...body("contracted"),
    })
  ).body;
  h.state.principal = admin;
  return (
    await h.post(`brokerage/deals/${created.id}/decision`, {
      requestId: randomUUID(),
      version: 0,
      decision: "approved",
      developerCommissionBps: 500,
    })
  ).body;
}

test("a deal says why finance did not book it instead of failing silently", async () => {
  const noSetup = await approvedContract();
  assert.equal(noSetup.approvalStatus, "approved");
  assert.equal(noSetup.financeNote, "finance_not_setup");

  h.state.principal = owner;
  await h.post("accounting/setup", {
    requestId: randomUUID(),
    year: Number(today.slice(0, 4)),
  });
  // No agreement for this developer: the percentage entered at approval
  // books the claim anyway, so nothing is left unbooked.
  const noAgreement = await approvedContract();
  assert.equal(noAgreement.financeNote, null);
  assert.ok(noAgreement.developerClaimObligationId);

  h.state.principal = owner;
  const party = (
    await h.db.query(
      "SELECT id FROM tenant.fin_parties WHERE company_id=$1 AND kind='developer' AND reference_id=$2",
      [owner.companyId, developer.id],
    )
  ).rows[0];
  await h.post("accounting/agreements", {
    requestId: randomUUID(),
    name: "Integrity agreement",
    developerId: party.id,
    mode: "percent",
    rateBps: 500,
    agentBps: 0,
    leadBps: 0,
    dueDays: 30,
  });
  const booked = await approvedContract();
  assert.ok(booked.developerClaimObligationId);
  assert.equal(booked.financeNote, null);
});

test("a finance database error rolls back only the finance step: the approval still saves, nothing half-written", async () => {
  await h.db
    .query(`CREATE FUNCTION public.bfi_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.kind='developer_claim' THEN RAISE EXCEPTION 'simulated finance outage'; END IF; RETURN NEW; END $$`);
  await h.db.query(
    "CREATE TRIGGER bfi_fail BEFORE INSERT ON tenant.fin_obligations FOR EACH ROW EXECUTE FUNCTION public.bfi_fail()",
  );
  try {
    const count = async () =>
      (
        await h.db.query(
          "SELECT count(*)::int n FROM tenant.fin_obligations WHERE company_id=$1",
          [owner.companyId],
        )
      ).rows[0].n;
    const before = await count();
    const deal = await approvedContract();
    assert.equal(deal.approvalStatus, "approved");
    assert.equal(deal.developerClaimObligationId, null);
    assert.match(
      deal.financeNote,
      /^posting_failed: .*simulated finance outage/,
    );
    assert.equal(await count(), before);
  } finally {
    await h.db.query("DROP TRIGGER bfi_fail ON tenant.fin_obligations");
    await h.db.query("DROP FUNCTION public.bfi_fail()");
  }
});

test("commission can only be recorded on an approved contract", async () => {
  h.state.principal = agent;
  const eoi = (
    await h.post("brokerage/deals", { requestId: randomUUID(), ...body("eoi") })
  ).body;
  h.state.principal = admin;
  const res = await h.post(
    "brokerage/commissions",
    {
      requestId: randomUUID(),
      dealId: eoi.id,
      entries: [{ userId: agent.id, amountMinor: "10000" }],
    },
    400,
  );
  assert.equal(res.body.code, "deal_not_contracted");
});

test("cancelling an approved contract credits the developer claim and reverses its posted commissions", async () => {
  const deal = await approvedContract();
  assert.ok(deal.developerClaimObligationId);
  h.state.principal = admin;
  await h.post("brokerage/commissions", {
    requestId: randomUUID(),
    dealId: deal.id,
    entries: [{ userId: agent.id, amountMinor: "75000" }],
  });
  const entry = (await h.get(`brokerage/commissions?dealId=${deal.id}`)).body
    .items[0];
  assert.equal(entry.posted, true);

  h.state.principal = owner;
  const fresh = (await h.get(`brokerage/deals/${deal.id}`)).body;
  const cancelled = (
    await h.post(`brokerage/deals/${deal.id}/update`, {
      requestId: randomUUID(),
      version: fresh.version,
      ...body("cancelled", { clientPhone: fresh.clientPhone }),
    })
  ).body;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.financeNote, null);
  assert.ok(cancelled.financeReversedAt);
  assert.equal(cancelled.developerClaimObligationId, null);

  const credit = (
    await h.db.query(
      "SELECT kind,net_minor::text AS net,status FROM tenant.fin_obligations WHERE company_id=$1 AND credit_for=$2",
      [owner.companyId, deal.developerClaimObligationId],
    )
  ).rows;
  assert.deepEqual(credit, [
    { kind: "credit_note", net: "25000000", status: "posted" },
  ]);
  const reversed = (await h.get(`brokerage/commissions?dealId=${deal.id}`)).body
    .items[0];
  assert.ok(reversed.reversedAt);
  const adjustment = (
    await h.db.query(
      "SELECT a.amount_minor::text AS amount FROM tenant.fin_adjustments a JOIN tenant.deal_commission_entries e ON e.obligation_id=a.obligation_id WHERE e.company_id=$1 AND e.deal_id=$2",
      [owner.companyId, deal.id],
    )
  ).rows;
  assert.deepEqual(adjustment, [{ amount: "75000" }]);
});

test("brokerage reports and overview count approved contracts, open deals and deal commissions", async () => {
  h.state.principal = owner;
  const report = (await h.get("reports?period=month")).body;
  // Approved contracts still contracted this month (the cancelled one is out).
  const contracts = (
    await h.db.query(
      "SELECT count(*)::int n,coalesce(sum(unit_value_minor),0)::text v FROM tenant.brokerage_deals WHERE company_id=$1 AND status='contracted' AND approval_status='approved'",
      [owner.companyId],
    )
  ).rows[0];
  assert.ok(contracts.n >= 3);
  assert.equal(report.summary.signedSales, contracts.n);
  assert.equal(report.summary.signedSaleValueMinor, contracts.v);
  const ali = report.owners.find((o) => o.name === "Agent Ali");
  assert.equal(ali.deals, contracts.n);
  assert.equal(report.summary.recordedPaidCommissionMinor, "75000");

  const overview = (await h.get("company-overview")).body;
  assert.equal(overview.metrics.pipeline.saleCount, 1); // the EOI
  assert.equal(overview.metrics.pipeline.saleValueMinor, "500000000");
  assert.equal(overview.metrics.pipeline.eoiCount, 1);
  assert.equal(overview.metrics.pipeline.eoiValueMinor, "500000000");
  assert.equal(overview.metrics.pipeline.reservedCount, 0);
  assert.equal(overview.metrics.pipeline.reservedValueMinor, "0");
  assert.equal(overview.metrics.paidCommissionMtd, "75000");
});

test("company overview carries the Today home stats: pipeline by lead status, comparisons, teams and top consultants", async () => {
  await h.db.query(
    'INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status,budget_minor) VALUES($1,\'L-HOT\',\'{"en":"Hot","ar":"Hot"}\',\'+201000000098\',\'res\',\'{"en":"Villa","ar":"Villa"}\',\'manual\',$2,\'hot_case\',700000000)',
    [owner.companyId, agent.id],
  );
  h.state.principal = owner;
  const home = (await h.get("company-overview")).body.home;
  const hot = home.leadPipeline.byStatus.find((r) => r.status === "hot_case");
  assert.equal(hot.count, 1);
  assert.equal(hot.budgetMinor, "700000000");
  assert.ok(
    !home.leadPipeline.byStatus.some((r) => r.status === "closed_deal"),
  );
  assert.equal(home.leadPipeline.addedWeekly.length, 8);
  assert.equal(home.leadPipeline.addedWeekly[7].to, today);
  assert.ok(BigInt(home.leadPipeline.addedMonthMinor) >= 0n);
  const signed = (
    await h.db.query(
      "SELECT count(*)::int n FROM tenant.brokerage_deals WHERE company_id=$1 AND status='contracted' AND approval_status='approved' AND (contracted_at AT TIME ZONE 'Africa/Cairo')::date>=date_trunc('month',$2::date)",
      [owner.companyId, today],
    )
  ).rows[0].n;
  assert.equal(home.signedMtd.count, signed);
  assert.equal(home.signedPrevMonth.count, 0);
  assert.equal(typeof home.newLeadsPrev7d, "number");
  // Company scope: standings, no per-person list.
  assert.equal(home.members, null);
  assert.ok(Array.isArray(home.teams));
  const top = home.topConsultants.find((x) => x.name === "Agent Ali");
  assert.equal(top.signed, signed);
  // An agent sees their own numbers only, without company standings.
  h.state.principal = agent;
  const mine = (await h.get("company-overview")).body.home;
  assert.equal(mine.teams, null);
  assert.equal(mine.topConsultants, null);
  assert.equal(mine.members, null);
  // A team leader gets each person's counts.
  h.state.principal = {
    ...agent,
    scope: "team",
    teamUserIds: [agent.id, admin.id],
  };
  const team = (await h.get("company-overview")).body.home;
  const ali = team.members.find((m) => m.name === "Agent Ali");
  assert.equal(ali.toContact, 1);
  assert.equal(typeof ali.lateTasks, "number");
  assert.equal(typeof ali.openDeals, "number");
  assert.equal(team.teams, null);
});
