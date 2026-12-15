import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { runMetaLeadSweep } from "../dist/modules/platform/integrations/meta-lead-sweep.js";
import { seal } from "../dist/modules/identity/welcome/welcome.service.js";

let h, p;
const WELCOME_KEY = Buffer.alloc(32, 7).toString("base64");
const env = { WELCOME_ENCRYPTION_KEY: WELCOME_KEY, META_API_VERSION: "v27.0" };

function mockFetch(responses) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const leadgenId = decodeURIComponent(String(url)).match(
      /graph\.facebook\.com\/[^/]+\/([^?]+)/,
    )[1];
    const r = responses[leadgenId];
    if (!r) throw Error("Unexpected leadgen id in test: " + leadgenId);
    return { ok: r.ok !== false, json: async () => r.body };
  };
  return () => {
    globalThis.fetch = original;
  };
}
async function seedConnection(companyId, token = "page-token-123", projectId = null) {
  const id = randomUUID();
  const encrypted = seal(token, WELCOME_KEY, `meta:${id}`);
  await h.db.query(
    "INSERT INTO platform.meta_connections(id,company_id,page_id,page_access_token,project_id) VALUES($1,$2,$3,$4,$5)",
    [id, companyId, "page-" + id, encrypted, projectId],
  );
  return id;
}
async function seedProject(companyId, code, archived = false) {
  return (
    await h.db.query(
      `INSERT INTO tenant.projects(company_id,code,name,developer,location,segment${archived ? ",archived_at" : ""}) VALUES($1,$2,'{"en":"p","ar":"p"}','{"en":"d","ar":"d"}','{"en":"l","ar":"l"}','res'${archived ? ",now()" : ""}) RETURNING id`,
      [companyId, code],
    )
  ).rows[0].id;
}
async function seedEvent(connectionId, leadgenId) {
  await h.db.query(
    "INSERT INTO platform.meta_lead_events(connection_id,leadgen_id,payload) VALUES($1,$2,'{}'::jsonb)",
    [connectionId, leadgenId],
  );
}
before(async () => {
  h = await tenantHarness();
  [p] = h.principals;
});
after(async () => h.close());

test("creates a lead from a Meta webhook event, source=social, segment null, routed like any other lead", async () => {
  const connId = await seedConnection(p.companyId);
  const leadgenId = "lg-" + randomUUID();
  await seedEvent(connId, leadgenId);
  const restore = mockFetch({
    [leadgenId]: {
      body: {
        field_data: [
          { name: "full_name", values: ["Meta Buyer One"] },
          { name: "phone_number", values: ["+12025551234"] },
          { name: "email", values: ["Buyer@Example.com"] },
        ],
      },
    },
  });
  let result;
  try {
    result = await runMetaLeadSweep(h.database, env);
  } finally {
    restore();
  }
  assert.equal(result.created, 1);
  assert.equal(result.failed, 0);
  const lead = (
    await h.db.query(
      "SELECT * FROM tenant.leads WHERE company_id=$1 AND phone='+12025551234'",
      [p.companyId],
    )
  ).rows[0];
  assert.ok(lead);
  assert.equal(lead.source, "social");
  assert.equal(lead.segment, null);
  assert.equal(lead.campaign_id, null);
  assert.equal(lead.email, "buyer@example.com");
  assert.equal(
    (
      await h.db.query(
        "SELECT status FROM platform.meta_lead_events WHERE leadgen_id=$1",
        [leadgenId],
      )
    ).rows[0].status,
    "processed",
  );
  assert.equal(
    (
      await h.get("leads/" + lead.id + "/activities")
    ).body.items.some((a) => a.kind === "lead.created" && a.actor === null),
    true,
  );
});

test("skips creating a duplicate when the phone already belongs to an active lead", async () => {
  const connId = await seedConnection(p.companyId);
  await h.db.query(
    "INSERT INTO tenant.leads(company_id,public_id,name,phone,want,source) VALUES($1,'L-EXIST','{\"en\":\"Existing\",\"ar\":\"Existing\"}','+12025559999','{\"en\":\"x\",\"ar\":\"x\"}','website')",
    [p.companyId],
  );
  const leadgenId = "lg-" + randomUUID();
  await seedEvent(connId, leadgenId);
  const restore = mockFetch({
    [leadgenId]: {
      body: {
        field_data: [
          { name: "full_name", values: ["Duplicate Buyer"] },
          { name: "phone_number", values: ["+12025559999"] },
        ],
      },
    },
  });
  let result;
  try {
    result = await runMetaLeadSweep(h.database, env);
  } finally {
    restore();
  }
  assert.equal(result.created, 0);
  assert.equal(result.skipped, 1);
  assert.equal(
    (
      await h.db.query(
        "SELECT count(*)::int AS n FROM tenant.leads WHERE company_id=$1 AND phone='+12025559999'",
        [p.companyId],
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (
      await h.db.query(
        "SELECT status FROM platform.meta_lead_events WHERE leadgen_id=$1",
        [leadgenId],
      )
    ).rows[0].status,
    "processed",
  );
});

test("marks an event failed when the Graph API call fails, and does not stop the sweep", async () => {
  const connId = await seedConnection(p.companyId);
  const leadgenId = "lg-" + randomUUID();
  await seedEvent(connId, leadgenId);
  const restore = mockFetch({
    [leadgenId]: { ok: false, body: { error: { message: "Invalid OAuth access token" } } },
  });
  let result;
  try {
    result = await runMetaLeadSweep(h.database, env);
  } finally {
    restore();
  }
  assert.equal(result.created, 0);
  assert.equal(result.failed, 1);
  const event = (
    await h.db.query(
      "SELECT status,error FROM platform.meta_lead_events WHERE leadgen_id=$1",
      [leadgenId],
    )
  ).rows[0];
  assert.equal(event.status, "failed");
  assert.match(event.error, /Invalid OAuth access token/);
});

test("marks a connection errored when its stored token cannot be decrypted, without affecting other connections", async () => {
  const badId = randomUUID();
  await h.db.query(
    "INSERT INTO platform.meta_connections(id,company_id,page_id,page_access_token) VALUES($1,$2,$3,'not-a-sealed-value')",
    [badId, p.companyId, "page-" + badId],
  );
  await seedEvent(badId, "lg-" + randomUUID());
  const goodConnId = await seedConnection(p.companyId);
  const leadgenId = "lg-" + randomUUID();
  await seedEvent(goodConnId, leadgenId);
  const restore = mockFetch({
    [leadgenId]: {
      body: {
        field_data: [
          { name: "full_name", values: ["Still Works"] },
          { name: "phone_number", values: ["+12025557777"] },
        ],
      },
    },
  });
  let result;
  try {
    result = await runMetaLeadSweep(h.database, env);
  } finally {
    restore();
  }
  assert.equal(result.created, 1);
  assert.equal(
    (
      await h.db.query(
        "SELECT status,last_error FROM platform.meta_connections WHERE id=$1",
        [badId],
      )
    ).rows[0].status,
    "error",
  );
});

test("assigns the project configured on the connection to the created lead", async () => {
  const projectId = await seedProject(p.companyId, "PRJ-META-1");
  const connId = await seedConnection(p.companyId, "page-token-123", projectId);
  const leadgenId = "lg-" + randomUUID();
  await seedEvent(connId, leadgenId);
  const restore = mockFetch({
    [leadgenId]: {
      body: {
        field_data: [
          { name: "full_name", values: ["Project Buyer"] },
          { name: "phone_number", values: ["+12025556001"] },
        ],
      },
    },
  });
  let result;
  try {
    result = await runMetaLeadSweep(h.database, env);
  } finally {
    restore();
  }
  assert.equal(result.created, 1);
  const lead = (
    await h.db.query(
      "SELECT project_id FROM tenant.leads WHERE company_id=$1 AND phone='+12025556001'",
      [p.companyId],
    )
  ).rows[0];
  assert.equal(lead.project_id, projectId);
});

test("leaves the lead's project empty if the configured project was archived since", async () => {
  const projectId = await seedProject(p.companyId, "PRJ-META-2", true);
  const connId = await seedConnection(p.companyId, "page-token-123", projectId);
  const leadgenId = "lg-" + randomUUID();
  await seedEvent(connId, leadgenId);
  const restore = mockFetch({
    [leadgenId]: {
      body: {
        field_data: [
          { name: "full_name", values: ["Archived Project Buyer"] },
          { name: "phone_number", values: ["+12025556002"] },
        ],
      },
    },
  });
  let result;
  try {
    result = await runMetaLeadSweep(h.database, env);
  } finally {
    restore();
  }
  assert.equal(result.created, 1);
  const lead = (
    await h.db.query(
      "SELECT project_id FROM tenant.leads WHERE company_id=$1 AND phone='+12025556002'",
      [p.companyId],
    )
  ).rows[0];
  assert.equal(lead.project_id, null);
});
