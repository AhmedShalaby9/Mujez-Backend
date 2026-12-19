import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";

let h, p, agent, other, mine, theirs, converted, lead, otherLead;
before(async () => {
  h = await tenantHarness();
  p = h.principals[0];
  p.company = { type: "brokerage" };
  h.state.principal = p;
  const role = (
    await h.db.query(
      "INSERT INTO tenant.roles(company_id,key,name,permissions,scope) VALUES($1,'agent_tcc','{}',ARRAY['leads.read','leads.manage','tasks.read','tasks.manage'],'own') RETURNING id",
      [p.companyId],
    )
  ).rows[0].id;
  const user = async (sub) =>
    (
      await h.db.query(
        "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,$2,'company_user',$2,$2||'@tcc.test',$3,'active') RETURNING id",
        [p.companyId, sub, role],
      )
    ).rows[0].id;
  agent = await user("tcc-agent");
  other = await user("tcc-other");
  let n = 0;
  const cc = async (name, owner) =>
    (
      await h.db.query(
        "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source) VALUES($1,$2,$3,$4,$4,'TCC') RETURNING id",
        [p.companyId, name, "+2010944000" + ++n, owner],
      )
    ).rows[0].id;
  const ld = async (name, owner, status) =>
    (
      await h.db.query(
        "INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status) VALUES($1,$2,$3,$4,'res',$7,'manual',$5,$6) RETURNING id",
        [p.companyId, "L-TCC" + ++n, { en: name, ar: name }, "+2010944000" + n, owner, status, { en: "Flat", ar: "" }],
      )
    ).rows[0].id;
  mine = await cc("Agent cold", agent);
  theirs = await cc("Other cold", other);
  converted = await cc("Converted cold", agent);
  lead = await ld("Agent lead", agent, "potential");
  otherLead = await ld("Other lead", other, "new_lead");
  await h.db.query("UPDATE tenant.cold_calls SET lead_id=$2,converted_at=now() WHERE id=$1", [converted, lead]);
});
after(() => h?.close());

const task = (extra) =>
  h.post("tasks", { requestId: randomUUID(), title: "Call back", priority: "med", assigneeId: agent, ...extra });

test("link options: the assignee's leads, then their cold calls", async () => {
  const r = (await h.get("tasks/link-options?assigneeId=" + agent)).body;
  assert.deepEqual(
    r.items.map((x) => [x.kind, x.name.en]),
    [
      ["lead", "Agent lead"],
      ["cold_call", "Agent cold"],
    ],
  );
  assert.equal((await h.get("tasks/link-options?assigneeId=" + agent + "&q=cold")).body.items.length, 1);
  // Without an assignee: the caller's own.
  assert.deepEqual((await h.get("tasks/link-options")).body.items, []);
  // Someone you can't see.
  h.state.principal = { ...p, id: agent, scope: "own", permissions: ["leads.read", "tasks.read", "tasks.manage"] };
  await h.get("tasks/link-options?assigneeId=" + other, 403);
  h.state.principal = p;
});

test("a task about a cold call: create, filter, show, switch to a lead", async () => {
  const t = (await task({ coldCallId: mine })).body;
  assert.deepEqual(t.coldCall, { id: mine, name: "Agent cold", phone: "+20109440001" });
  assert.equal(t.lead, null);
  const list = (await h.get("tasks?coldCallId=" + mine)).body;
  assert.deepEqual(list.items.map((x) => x.id), [t.id]);
  assert.equal((await h.get("tasks?q=Agent%20cold")).body.items.some((x) => x.id === t.id), true);
  // Editing other fields keeps the cold call.
  const kept = (
    await h.post(`tasks/${t.id}/update`, { requestId: randomUUID(), version: t.version, title: "Call back today", priority: "high", assigneeId: agent })
  ).body;
  assert.equal(kept.coldCall.id, mine);
  // Picking a lead replaces it.
  const moved = (
    await h.post(`tasks/${t.id}/update`, { requestId: randomUUID(), version: kept.version, title: "Call back today", priority: "high", assigneeId: agent, leadId: lead })
  ).body;
  assert.equal(moved.coldCall, null);
  assert.equal(moved.lead.id, lead);
});

test("refused: both links, a converted cold call, a hidden cold call", async () => {
  const both = await h.post("tasks", { requestId: randomUUID(), title: "Both", priority: "med", assigneeId: agent, coldCallId: mine, leadId: lead }, 400);
  assert.match(both.body.message, /not both/);
  await h.post("tasks", { requestId: randomUUID(), title: "Converted", priority: "med", assigneeId: agent, coldCallId: converted }, 400);
  await h.post("tasks", { requestId: randomUUID(), title: "Missing", priority: "med", assigneeId: agent, coldCallId: randomUUID() }, 400);
  h.state.principal = { ...p, id: agent, scope: "own", permissions: ["leads.read", "tasks.read", "tasks.manage"] };
  await h.post("tasks", { requestId: randomUUID(), title: "Hidden", priority: "med", assigneeId: agent, coldCallId: theirs }, 400);
  h.state.principal = p;
  assert.ok(otherLead);
});
