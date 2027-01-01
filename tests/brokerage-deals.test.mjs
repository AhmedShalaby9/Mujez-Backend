import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";

let h, owner, agent, leadId, developer, project;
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

test("sales deal waits for admin approval; approved contracted deal closes the lead", async () => {
  h.state.principal = agent;
  assert.equal(
    (await h.get("brokerage/deals/leads?search=Lead")).body[0].id,
    leadId,
  );
  await h.post(
    "brokerage/deals",
    deal({ sellingType: "resale", status: "eoi" }),
    400,
  );
  await h.post("brokerage/deals", deal({ documents: [] }), 400);
  const created = (await h.post("brokerage/deals", deal())).body;
  assert.equal(created.approvalStatus, "pending");
  assert.equal(
    (
      await h.db.query(
        "SELECT brokerage_status FROM tenant.leads WHERE id=$1",
        [leadId],
      )
    ).rows[0].brokerage_status,
    "potential",
  );
  await h.post(
    `brokerage/deals/${created.id}/decision`,
    { requestId: randomUUID(), version: 0, decision: "approved", developerCommissionBps: 500 },
    403,
  );
  h.state.principal = owner;
  const approved = (
    await h.post(`brokerage/deals/${created.id}/decision`, {
      requestId: randomUUID(),
      version: 0,
      decision: "approved", developerCommissionBps: 500,
      reason: "",
    })
  ).body;
  assert.equal(approved.approvalStatus, "approved");
  assert.equal(
    (
      await h.db.query(
        "SELECT brokerage_status,stage FROM tenant.leads WHERE id=$1",
        [leadId],
      )
    ).rows[0].brokerage_status,
    "closed_deal",
  );
  h.state.principal = agent;
  const unchanged = (
    await h.post(`brokerage/deals/${created.id}/update`, {
      ...deal({ documents: [] }),
      version: 0,
    })
  ).body;
  assert.equal(unchanged.approvalStatus, "approved");
  assert.equal(unchanged.version, 0);
  const edited = (
    await h.post(`brokerage/deals/${created.id}/update`, {
      ...deal({ clientName: "Buyer changed", documents: [] }),
      version: 0,
    })
  ).body;
  assert.equal(edited.approvalStatus, "pending");
  h.state.principal = owner;
  await h.post(
    `brokerage/deals/${created.id}/decision`,
    { requestId: randomUUID(), version: 0, decision: "approved", developerCommissionBps: 500 },
    409,
  );
  const rejected = (
    await h.post(`brokerage/deals/${created.id}/decision`, {
      requestId: randomUUID(),
      version: 1,
      decision: "rejected",
      reason: "Wrong buyer details",
    })
  ).body;
  assert.equal(rejected.approvalStatus, "rejected");
  const adminCreated = (
    await h.post("brokerage/deals", deal({ status: "reservation" }))
  ).body;
  assert.equal(adminCreated.approvalStatus, "approved");
  const adminEdited = (
    await h.post(`brokerage/deals/${created.id}/update`, {
      ...deal({ clientName: "Corrected buyer", documents: [] }),
      version: 1,
    })
  ).body;
  assert.equal(adminEdited.approvalStatus, "approved");
  await h.post(
    `brokerage/developers/${developer.id}/archive`,
    { requestId: randomUUID(), version: 0 },
    409,
  );
  const renamed = (
    await h.post(`brokerage/developers/${developer.id}/update`, {
      requestId: randomUUID(),
      name: "Developer B",
      version: 0,
    })
  ).body;
  assert.equal(renamed.name, "Developer B");
  assert.equal(
    (await h.get(`brokerage/deals/${created.id}`)).body.developer,
    "Developer B",
  );
  assert.equal(
    (await h.get(`brokerage/deals/${created.id}`)).body.documents.length,
    1,
  );
});

test("only admins delete scoped deal files, with version checks and audit", async () => {
  h.state.principal = owner;
  const created = (await h.post("brokerage/deals", deal())).body;
  const detail = (await h.get(`brokerage/deals/${created.id}`)).body;
  const docId = detail.documents[0].id;
  const path = `brokerage/deals/${created.id}/documents/${docId}/delete`;
  h.state.principal = agent;
  await h.post(path, { version: detail.version }, 403);
  h.state.principal = owner;
  await h.post(path, {}, 400);
  h.state.principal = { ...owner, companyId: h.principals[1].companyId };
  await h.post(path, { version: detail.version }, 404);
  h.state.principal = owner;
  await h.post(path, { version: detail.version + 1 }, 409);
  await h.post(`brokerage/deals/${created.id}/documents/${randomUUID()}/delete`, { version: detail.version }, 404);
  const removed = await h.post(path, { version: detail.version });
  assert.equal(removed.body.deleted, true);
  assert.equal(removed.body.version, detail.version + 1);
  const audit = (await h.db.query("SELECT actor_user_id FROM tenant.audit_logs WHERE company_id=$1 AND resource_id=$2 AND action='brokerage.deal.document_deleted'", [owner.companyId, created.id])).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_user_id, owner.id);
  await h.get(`brokerage/deals/${created.id}/documents/${docId}`, 404);
  assert.equal((await h.get(`brokerage/deals/${created.id}`)).body.documents.length, 0);
  h.state.principal = agent;
  const second = (await h.post("brokerage/deals", deal())).body;
  const secondDetail = (await h.get(`brokerage/deals/${second.id}`)).body;
  h.state.principal = { ...agent, role: "sales_manager", roles: ["sales_manager", "sales_admin"], scope: "company" };
  // The dashboard sends a requestId with every write; it is accepted too.
  await h.post(`brokerage/deals/${second.id}/documents/${secondDetail.documents[0].id}/delete`, { version: secondDetail.version, requestId: randomUUID() });
});

test("Sales Admin assigned as an additional role can approve a deal", async () => {
  h.state.principal = agent;
  const created = (await h.post("brokerage/deals", deal())).body;
  assert.equal(created.approvalStatus, "pending");

  h.state.principal = {
    ...agent,
    role: "sales_manager",
    roles: ["sales_manager", "sales_admin"],
    scope: "company",
  };
  assert.equal((await h.get("brokerage/deals/options")).body.canApprove, true);
  const approved = (
    await h.post(`brokerage/deals/${created.id}/decision`, {
      requestId: randomUUID(),
      version: 0,
      decision: "approved", developerCommissionBps: 500,
    })
  ).body;
  assert.equal(approved.approvalStatus, "approved");
});

test("EOI and reservation changes save straight through for anyone; only the move into a signed contract needs admin approval", async () => {
  h.state.principal = agent;
  const eoi = (await h.post("brokerage/deals", deal({ status: "eoi" }))).body;
  assert.equal(eoi.approvalStatus, "approved");
  const reserved = (
    await h.post(`brokerage/deals/${eoi.id}/update`, {
      ...deal({
        status: "reservation",
        clientName: "Still looking",
        documents: [],
      }),
      version: eoi.version,
    })
  ).body;
  assert.equal(reserved.approvalStatus, "approved");
  const contracted = (
    await h.post(`brokerage/deals/${eoi.id}/update`, {
      ...deal({ status: "contracted", documents: [] }),
      version: reserved.version,
    })
  ).body;
  assert.equal(contracted.approvalStatus, "pending");
});

test("contracts list filters by first approval date, agent and lead", async () => {
  h.state.principal = agent;
  const created = (await h.post("brokerage/deals", deal())).body;
  const base = "brokerage/deals?contracts=true";
  const ids = async (query = "") =>
    (await h.get(base + query)).body.items.map((x) => x.id);
  assert.equal(created.contractedAt, null);
  assert.equal((await ids()).includes(created.id), false);
  h.state.principal = owner;
  const approved = (
    await h.post(`brokerage/deals/${created.id}/decision`, {
      requestId: randomUUID(),
      version: 0,
      decision: "approved", developerCommissionBps: 500,
    })
  ).body;
  assert.equal(approved.contractedAt, approved.approvedAt);
  assert.equal(approved.contractModifiedAt, null);
  // 22:30 UTC on the 9th is already the 10th in Cairo. The trigger keeps the
  // date fixed, so it is lifted to move this fixture into the past.
  await h.db.exec(
    "ALTER TABLE tenant.brokerage_deals DISABLE TRIGGER brokerage_contract_dates",
  );
  await h.db.query(
    "UPDATE tenant.brokerage_deals SET contracted_at='2026-01-09T22:30:00Z' WHERE id=$1",
    [created.id],
  );
  await h.db.exec(
    "ALTER TABLE tenant.brokerage_deals ENABLE TRIGGER brokerage_contract_dates",
  );
  assert.deepEqual(
    await ids("&contractedFrom=2026-01-10&contractedTo=2026-01-10"),
    [created.id],
  );
  assert.deepEqual(await ids("&contractedTo=2026-01-09"), []);
  assert.equal(
    (await ids(`&agentId=${agent.id}&leadId=${leadId}`)).includes(created.id),
    true,
  );
  assert.deepEqual(await ids(`&agentId=${owner.id}`), []);
  assert.deepEqual(await ids(`&leadId=${randomUUID()}`), []);
  assert.equal((await ids("&search=Lead")).includes(created.id), true);
  await h.get(base + "&contractedFrom=2026-13-01", 400);
});

test("a contract keeps its first date and records later changes", async () => {
  h.state.principal = owner;
  const created = (await h.post("brokerage/deals", deal())).body;
  assert.ok(created.contractedAt);
  assert.equal(created.contractModifiedAt, null);
  const listed = async () =>
    (await h.get("brokerage/deals?contracts=true&limit=100")).body.items.find(
      (x) => x.id === created.id,
    );

  // A salesperson adding only a document sends it back for approval.
  h.state.principal = agent;
  const changed = (
    await h.post(`brokerage/deals/${created.id}/update`, {
      ...deal(),
      version: 0,
    })
  ).body;
  assert.equal(changed.approvalStatus, "pending");
  assert.equal(changed.contractedAt, created.contractedAt);
  assert.ok(changed.contractModifiedAt);
  assert.equal((await listed()).contractedAt, created.contractedAt);
  assert.equal(
    (await h.get(`brokerage/deals/${created.id}`)).body.documents.length,
    2,
  );

  h.state.principal = owner;
  const again = (
    await h.post(`brokerage/deals/${created.id}/decision`, {
      requestId: randomUUID(),
      version: 1,
      decision: "approved", developerCommissionBps: 500,
    })
  ).body;
  assert.equal(again.contractedAt, created.contractedAt);
  assert.ok(
    Date.parse(again.contractModifiedAt) >=
      Date.parse(changed.contractModifiedAt),
  );

  const cancelled = (
    await h.post(`brokerage/deals/${created.id}/update`, {
      ...deal({ status: "cancelled", documents: [] }),
      version: 1,
    })
  ).body;
  assert.equal(cancelled.contractedAt, created.contractedAt);
  assert.equal((await listed()).status, "cancelled");
});

test("the owner and Sales Admins are notified about every deal step", async () => {
  async function member(key, additional) {
    const roleId = async (k) =>
      (
        await h.db.query(
          "INSERT INTO tenant.roles(company_id,key,name,permissions,scope) VALUES($1,$2,'{}',ARRAY['leads.read','leads.manage'],'company') ON CONFLICT(company_id,key) DO UPDATE SET key=excluded.key RETURNING id",
          [owner.companyId, k],
        )
      ).rows[0].id;
    const id = (
      await h.db.query(
        "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,$2,'company_user',$2,$3,$4,'active') RETURNING id",
        [
          owner.companyId,
          key,
          key + "@deals.test",
          await roleId(additional ? "sales_manager" : "sales_admin"),
        ],
      )
    ).rows[0].id;
    if (additional)
      await h.db.query(
        "INSERT INTO tenant.user_additional_roles(company_id,user_id,role_id) VALUES($1,$2,$3)",
        [owner.companyId, id, await roleId("sales_admin")],
      );
    return id;
  }
  const primary = await member("notify-primary", false);
  const extra = await member("notify-extra", true);
  const received = async (dealId, kind) =>
    (
      await h.db.query(
        "SELECT n.user_id,n.title FROM tenant.notifications n JOIN tenant.outbox_events e ON e.id=n.event_id WHERE e.aggregate_id=$1 AND n.kind=$2",
        [dealId, kind],
      )
    ).rows;
  const sorted = (rows) => rows.map((x) => x.user_id).sort();

  h.state.principal = agent;
  const created = (await h.post("brokerage/deals", deal())).body;
  const onCreate = await received(created.id, "brokerage.deal.created");
  assert.deepEqual(sorted(onCreate), [owner.id, primary, extra].sort());
  assert.match(
    onCreate[0].title,
    /New deal \(pending approval\) · Actual buyer · by Agent/,
  );

  await h.post(`brokerage/deals/${created.id}/update`, {
    ...deal({ clientName: "Updated buyer", documents: [] }),
    version: 0,
  });
  assert.equal(
    (await received(created.id, "brokerage.deal.updated")).length,
    3,
  );

  h.state.principal = owner;
  await h.post(`brokerage/deals/${created.id}/decision`, {
    requestId: randomUUID(),
    version: 1,
    decision: "approved", developerCommissionBps: 500,
  });
  // The approver does not notify themselves.
  assert.deepEqual(
    sorted(await received(created.id, "brokerage.deal.approved")),
    [primary, extra].sort(),
  );
});

test("a contract file is required to become contracted", async () => {
  h.state.principal = owner;
  const file = (kind) => ({
    kind,
    fileName: kind + ".pdf",
    mimeType: "application/pdf",
    data: Buffer.from("%PDF-1.4").toString("base64"),
  });
  const refused = await h.post(
    "brokerage/deals",
    deal({ status: "contracted", documents: [file("reservation")] }),
    400,
  );
  assert.match(refused.body.message, /contract document/);
  const open = (
    await h.post(
      "brokerage/deals",
      deal({ status: "reservation", documents: [file("reservation")] }),
    )
  ).body;
  const move = (version, documents, status = 201) =>
    h.post(
      "brokerage/deals/" + open.id + "/update",
      { ...deal({ status: "contracted", documents }), version },
      status,
    );
  await move(open.version, [], 400);
  await move(open.version, [file("id_copy")], 400);
  const contracted = (await move(open.version, [file("contract")])).body;
  assert.equal(contracted.status, "contracted");
  // Already contracted: later edits need no further file.
  await move(contracted.version, []);
});

test("deals filter by several statuses, creation period and my deals, with faceted counts", async () => {
  h.state.principal = owner;
  const made = {};
  for (const [key, status, yearsAgo, mine] of [
    ["a", "eoi", 0, false],
    ["b", "reservation", 0, true],
    ["c", "contracted", 0, true],
    ["d", "reservation", 1, false],
    ["e", "cancelled", 3, false],
  ]) {
    const status0 = status === "cancelled" ? "reservation" : status;
    const r = (
      await h.post(
        "brokerage/deals",
        deal({
          clientName: "Facet " + key,
          status: status0,
          agentId: mine ? owner.id : agent.id,
        }),
      )
    ).body;
    await h.db.query(
      `UPDATE tenant.brokerage_deals SET status=$2,
       created_at=(date_trunc('month',now() AT TIME ZONE 'Africa/Cairo')
         - $3::int * interval '1 year') AT TIME ZONE 'Africa/Cairo'
       WHERE id=$1`,
      [r.id, status, yearsAgo],
    );
    made[key] = r.id;
  }
  const get = async (query) =>
    (await h.get("brokerage/deals?limit=100&search=Facet" + query)).body;
  const keys = (body) =>
    body.items
      .map((d) => d.clientName.slice(-1))
      .sort()
      .join("");
  let r = await get("");
  assert.equal(keys(r), "abcde");
  assert.deepEqual(r.periods, { month: 3, year: 3, lastYear: 1 });
  r = await get("&statuses=reservation,contracted");
  assert.equal(keys(r), "bcd");
  assert.deepEqual(r.periods, { month: 2, year: 2, lastYear: 1 });
  // Status counts ignore the status filter, so every chip keeps its number.
  assert.deepEqual(r.summary, {
    eoi: 1,
    reservation: 2,
    contracted: 1,
    cancelled: 1,
  });
  r = await get("&period=month");
  assert.equal(keys(r), "abc");
  assert.deepEqual(r.summary, { eoi: 1, reservation: 1, contracted: 1 });
  r = await get("&period=last_year&statuses=reservation");
  assert.equal(keys(r), "d");
  r = await get("&mine=true&period=month");
  assert.equal(keys(r), "bc");
  await h.get("brokerage/deals?statuses=reservation,unknown", 400);
  await h.get("brokerage/deals?period=week", 400);
});

test("deal list counts per approval state, and search finds a unit number", async () => {
  h.state.principal = owner;
  const ids = [];
  for (const [key, approval] of [
    ["p", "pending"],
    ["q", "pending"],
    ["r", "rejected"],
    ["s", "approved"],
  ]) {
    const r = (
      await h.post(
        "brokerage/deals",
        deal({
          clientName: "Approval " + key,
          status: "reservation",
          details: { ...details, unitNumber: "AP-" + key.toUpperCase() + "-77" },
        }),
      )
    ).body;
    await h.db.query(
      "UPDATE tenant.brokerage_deals SET approval_status=$2 WHERE id=$1",
      [r.id, approval],
    );
    ids.push(r.id);
  }
  const get = async (query) =>
    (await h.get("brokerage/deals?limit=100&search=Approval" + query)).body;
  let r = await get("");
  assert.deepEqual(r.approvals, { pending: 2, rejected: 1, approved: 1 });
  // The approval filter narrows the list and the status counts, not its own counts.
  r = await get("&approval=pending");
  assert.equal(r.total, 2);
  assert.deepEqual(r.summary, { reservation: 2 });
  assert.deepEqual(r.approvals, { pending: 2, rejected: 1, approved: 1 });
  // Other filters do narrow the approval counts.
  r = await get("&statuses=contracted");
  assert.deepEqual(r.approvals, {});
  // The unit number is searchable.
  const unit = (await h.get("brokerage/deals?limit=100&search=AP-R-77")).body;
  assert.deepEqual(
    unit.items.map((d) => d.id),
    [ids[2]],
  );
});

test("only the owner and Sales Admins see the Inventory developers list", async () => {
  h.state.principal = agent;
  await h.get("brokerage/developers", 403);
  h.state.principal = { ...agent, role: "sales_admin", roles: ["sales_admin"] };
  assert.ok(
    (await h.get("brokerage/developers")).body.some(
      (d) => d.id === developer.id,
    ),
  );
  h.state.principal = owner;
  assert.ok(
    (await h.get("brokerage/developers")).body.some(
      (d) => d.id === developer.id,
    ),
  );
});
test("0 delivery years means ready to move, and a client number from any country is accepted", async () => {
  h.state.principal = owner;
  const ready = (
    await h.post(
      "brokerage/deals",
      deal({
        status: "eoi",
        clientPhone: "+97412345",
        details: { ...details, deliveryYears: 0 },
      }),
    )
  ).body;
  assert.equal(ready.details.deliveryYears, 0);
  assert.equal(ready.clientPhone, "+97412345");
  await h.post(
    "brokerage/deals",
    deal({
      status: "eoi",
      details: { ...details, deliveryYears: -1 },
      documents: [],
    }),
    400,
  );
  // Leads too: short and long numbers from other countries, and the local Egyptian form.
  for (const [input, stored] of [
    ["+44 20 7946 0958", "+442079460958"],
    ["+968 2412 3456", "+96824123456"],
    ["+86 138 0013 8000 12", "+861380013800012"],
    ["01012345679", "+201012345679"],
  ]) {
    const lead = (
      await h.post("leads", {
        requestId: randomUUID(),
        name: "Abroad " + stored,
        phone: input,
        segment: "res",
        want: "Apartment",
        source: "manual",
      })
    ).body;
    assert.equal(lead.phone, stored);
  }
  await h.post(
    "leads",
    {
      requestId: randomUUID(),
      name: "No country",
      phone: "12345",
      segment: "res",
      want: "Apartment",
      source: "manual",
    },
    400,
  );
});
test("an inventory project can be tied to a developer chosen from the company's list", async () => {
  h.state.principal = owner;
  const made = (
    await h.post("projects", {
      requestId: randomUUID(),
      code: "PICKDEV",
      name: "Picked developer project",
      developer: "anything typed",
      developerId: developer.id,
      location: "New Capital",
      segment: "res",
    })
  ).body;
  assert.equal(made.developerId, developer.id);
  const current = (await h.get("brokerage/developers")).body.find(
    (d) => d.id === developer.id,
  );
  assert.equal(
    made.developer.en,
    current.name,
    "the chosen developer's own name",
  );
  // The deal form lists it under that developer.
  const options = (await h.get("brokerage/deals/options")).body;
  assert.ok(
    options.projects.some(
      (p) => p.id === made.id && p.developerId === developer.id,
    ),
  );
  // An unknown developer is refused; the typed name alone still works as before.
  await h.post(
    "projects",
    {
      requestId: randomUUID(),
      code: "BADDEV",
      name: "Bad developer project",
      developer: "Developer A",
      developerId: randomUUID(),
      location: "Cairo",
      segment: "res",
    },
    400,
  );
});
test("a project can be saved without a location", async () => {
  h.state.principal = owner;
  const made = (
    await h.post("projects", {
      requestId: randomUUID(),
      code: "NOLOC",
      name: "No location project",
      developer: "Developer",
      developerId: developer.id,
      segment: "res",
    })
  ).body;
  assert.equal(made.location.en, "");
});
test("deal detail names who created and approved it and who did each step", async () => {
  h.state.principal = owner;
  const made = (
    await h.post("brokerage/deals", deal({ status: "reservation" }))
  ).body;
  const d = (await h.get("brokerage/deals/" + made.id)).body;
  assert.ok(d.createdByName);
  assert.equal(d.approvedByName, d.createdByName);
  assert.ok(d.events.length >= 1);
  assert.ok(
    d.events.every((e) => typeof e.actorName === "string" && e.actorName),
  );
});

test("approving a contract needs the developer's commission, set only by the owner or a Sales Admin and hidden from agents", async () => {
  // An agent submits a contract; a percentage they send is ignored.
  h.state.principal = agent;
  const pending = (
    await h.post(
      "brokerage/deals",
      deal({ clientPhone: "+201000000301", developerCommissionBps: 9000 }),
    )
  ).body;
  assert.equal(pending.approvalStatus, "pending");
  assert.equal(pending.developerCommissionBps, undefined);

  h.state.principal = owner;
  // Without a percentage the contract cannot be approved...
  const refused = await h.post(
    `brokerage/deals/${pending.id}/decision`,
    { requestId: randomUUID(), version: 0, decision: "approved" },
    400,
  );
  assert.match(refused.body.message, /developer commission percentage/);
  // ...nor with one out of range.
  for (const bad of [0, 10001, 2.5])
    await h.post(
      `brokerage/deals/${pending.id}/decision`,
      {
        requestId: randomUUID(),
        version: 0,
        decision: "approved",
        developerCommissionBps: bad,
      },
      400,
    );
  const approved = (
    await h.post(`brokerage/deals/${pending.id}/decision`, {
      requestId: randomUUID(),
      version: 0,
      decision: "approved",
      developerCommissionBps: 250,
    })
  ).body;
  assert.equal(approved.approvalStatus, "approved");
  assert.equal(approved.developerCommissionBps, 250);
  assert.equal(
    (
      await h.db.query(
        "SELECT developer_commission_bps FROM tenant.brokerage_deals WHERE id=$1",
        [pending.id],
      )
    ).rows[0].developer_commission_bps,
    250,
  );

  // The agent never sees it, in the list or on the deal page.
  h.state.principal = agent;
  const mine = (await h.get(`brokerage/deals/${pending.id}`)).body;
  assert.equal(mine.developerCommissionBps, undefined);
  assert.equal(mine.suggestedDeveloperCommissionBps, undefined);
  assert.ok(
    (await h.get("brokerage/deals?limit=100")).body.items.every(
      (d) => d.developerCommissionBps === undefined,
    ),
  );

  // Rejecting needs no percentage.
  const another = (
    await h.post("brokerage/deals", deal({ clientPhone: "+201000000302" }))
  ).body;
  h.state.principal = owner;
  // The deal page suggests the rate last used with this developer.
  assert.equal(
    (await h.get(`brokerage/deals/${another.id}`)).body
      .suggestedDeveloperCommissionBps,
    250,
  );
  // So does the new-deal form, per developer, for approvers only.
  const offered = (await h.get("brokerage/deals/options")).body.developers.find(
    (d) => d.id === developer.id,
  );
  assert.equal(offered.suggestedCommissionBps, 250);
  assert.equal(offered.suggestedCommissionSource, "last_deal");
  h.state.principal = agent;
  assert.ok(
    (await h.get("brokerage/deals/options")).body.developers.every(
      (d) => d.suggestedCommissionBps === undefined,
    ),
  );
  h.state.principal = owner;
  await h.post(`brokerage/deals/${another.id}/decision`, {
    requestId: randomUUID(),
    version: 0,
    decision: "rejected",
    reason: "Wrong unit",
  });

  // The owner saving a contract (which approves it) must give one too;
  // EOI and reservations don't need it.
  const { developerCommissionBps: _, ...noRate } = deal({
    clientPhone: "+201000000303",
  });
  const r = await h.post("brokerage/deals", noRate, 400);
  assert.match(r.body.message, /developer commission percentage/);
  const eoi = (
    await h.post("brokerage/deals", {
      ...noRate,
      requestId: randomUUID(),
      status: "eoi",
      documents: [{ ...document, kind: "eoi" }],
    })
  ).body;
  assert.equal(eoi.approvalStatus, "approved");
  assert.equal(eoi.developerCommissionBps, null);
  // Converting it to a contract asks for the percentage, then keeps it.
  const { documents: __, ...eoiBody } = noRate;
  await h.post(
    `brokerage/deals/${eoi.id}/update`,
    {
      ...eoiBody,
      requestId: randomUUID(),
      version: eoi.version,
      documents: [document],
    },
    400,
  );
  const contracted = (
    await h.post(`brokerage/deals/${eoi.id}/update`, {
      ...eoiBody,
      requestId: randomUUID(),
      version: eoi.version,
      documents: [document],
      developerCommissionBps: 300,
    })
  ).body;
  assert.equal(contracted.status, "contracted");
  assert.equal(contracted.developerCommissionBps, 300);
  // Later edits keep the stored percentage without sending it again.
  const renamed = (
    await h.post(`brokerage/deals/${eoi.id}/update`, {
      ...eoiBody,
      requestId: randomUUID(),
      version: contracted.version,
      clientName: "Renamed buyer",
    })
  ).body;
  assert.equal(renamed.developerCommissionBps, 300);
});
