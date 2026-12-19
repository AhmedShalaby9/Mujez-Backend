import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";

let h, p;
before(async () => {
  h = await tenantHarness();
  p = h.principals[0];
  p.company = { type: "brokerage" };
  h.state.principal = p;
  const add = (phone, name, o = {}) =>
    h.db.query(
      `INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source,outcome,last_called_at,created_at,returned_at,pipeline_status)
       VALUES($1,$2,$3,$4,$4,'FILTERS',$5,$6,$7,$8,$9)`,
      [
        p.companyId,
        name,
        phone,
        p.id,
        o.outcome ?? null,
        o.calledAt ?? null,
        o.createdAt ?? "2026-12-10T10:00:00+02:00",
        o.returnedAt ?? null,
        o.pipeline ?? null,
      ],
    );
  await add("+201099900001", "Never called");
  await add("+201099900002", "No answer", {
    outcome: "no_answer",
    calledAt: "2026-12-15T23:30:00+02:00",
  });
  await add("+201099900003", "Busy", {
    outcome: "busy",
    calledAt: "2026-12-16T00:30:00+02:00",
    createdAt: "2026-12-01T09:00:00+02:00",
  });
  await add("+201099900004", "Wrong", {
    outcome: "wrong_number",
    calledAt: "2026-12-17T10:00:00+02:00",
  });
  await add("+201099900005", "Returned", {
    returnedAt: "2026-12-12T10:00:00+02:00",
  });
});
after(() => h?.close());

const names = async (query, status = 200) => {
  const r = await h.get(
    "cold-calls?source=FILTERS&status=all&" + query,
    status,
  );
  return status === 200 ? r.body.items.map((x) => x.name).sort() : r.body;
};

test("several last outcomes at once, and none = never called", async () => {
  assert.deepEqual(await names("outcomes=no_answer,busy"), [
    "Busy",
    "No answer",
  ]);
  assert.deepEqual(await names("outcomes=none"), ["Never called", "Returned"]);
  assert.deepEqual(await names("outcomes=none,wrong_number"), [
    "Never called",
    "Returned",
    "Wrong",
  ]);
  // The single outcome still works, and adds to the list.
  assert.deepEqual(await names("outcome=busy"), ["Busy"]);
  assert.deepEqual(await names("outcome=none"), ["Never called", "Returned"]);
  await names("outcomes=nope", 400);
});

test("added and last-called dates are Cairo calendar days", async () => {
  assert.deepEqual(await names("addedFrom=2026-12-01&addedTo=2026-12-01"), [
    "Busy",
  ]);
  assert.deepEqual(
    await names("addedFrom=2026-12-05").then((x) => x.length),
    4,
  );
  // 23:30 Cairo on the 15th stays the 15th; 00:30 on the 16th is the 16th.
  assert.deepEqual(await names("calledFrom=2026-12-15&calledTo=2026-12-15"), [
    "No answer",
  ]);
  assert.deepEqual(await names("calledFrom=2026-12-16"), ["Busy", "Wrong"]);
  assert.deepEqual(await names("calledTo=2026-12-16&outcomes=busy"), ["Busy"]);
  await names("calledFrom=2026-12-17&calledTo=2026-12-16", 400);
  await names("addedFrom=2026-02-30", 400);
  await names("addedFrom=17-12-2026", 400);
});

test("assignment: assigned leaves out returned ones; summary counts never called", async () => {
  assert.deepEqual(await names("assignment=assigned"), [
    "Busy",
    "Never called",
    "No answer",
    "Wrong",
  ]);
  assert.deepEqual(await names("assignment=returned"), ["Returned"]);
  const r = await h.get("cold-calls?source=FILTERS&status=all");
  assert.equal(typeof r.body.summary.notCalled, "number");
  assert.ok(r.body.summary.notCalled >= 2);
});

test("several sources, owners and teams; active leaves out the pipeline", async () => {
  const role = (
    await h.db.query(
      "INSERT INTO tenant.roles(company_id,key,name,permissions,scope) VALUES($1,'agent_ccf','{}',ARRAY['leads.read'],'own') RETURNING id",
      [p.companyId],
    )
  ).rows[0].id;
  const user = async (sub) =>
    (
      await h.db.query(
        "INSERT INTO tenant.users(company_id,oidc_subject,identity_pool,name,email,role_id,status) VALUES($1,$2,'company_user',$2,$2||'@ccf.test',$3,'active') RETURNING id",
        [p.companyId, sub, role],
      )
    ).rows[0].id;
  const a = await user("ccf-a"),
    b = await user("ccf-b");
  const team = async (name, lead) =>
    (
      await h.db.query(
        "INSERT INTO tenant.teams(company_id,name,lead_user_id) VALUES($1,$2,$3) RETURNING id",
        [p.companyId, name, lead],
      )
    ).rows[0].id;
  const ta = await team("CCF A", a),
    tb = await team("CCF B", null);
  await h.db.query("UPDATE tenant.users SET team_id=$2 WHERE id=$1", [b, tb]);
  let seq = 0;
  const add = (name, owner, source, pipeline = null) =>
    h.db.query(
      "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source,pipeline_status) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [p.companyId, name, "+20109887000" + ++seq, owner, p.id, source, pipeline],
    );
  await add("Expo A", a, "Expo, Dec");
  await add("Expo B", b, "Expo, Dec");
  await add("Web B", b, "MULTI web");
  await add("Pipe A", a, "MULTI web", "potential");
  const list = async (query) =>
    (await h.get("cold-calls?status=all&" + query)).body.items
      .map((x) => x.name)
      .sort();
  const two = "sources=" + encodeURIComponent("Expo, Dec") + "&sources=MULTI%20web";
  assert.deepEqual(await list(two), ["Expo A", "Expo B", "Pipe A", "Web B"]);
  // One source with a comma in its name stays one source.
  assert.deepEqual(await list("sources=" + encodeURIComponent("Expo, Dec")), ["Expo A", "Expo B"]);
  assert.deepEqual(await list(two + "&ownerIds=" + b), ["Expo B", "Web B"]);
  assert.deepEqual(await list(two + "&ownerIds=" + a + "," + b), ["Expo A", "Expo B", "Pipe A", "Web B"]);
  assert.deepEqual(await list(two + "&teamIds=" + tb), ["Expo B", "Web B"]);
  assert.deepEqual(await list(two + "&teamIds=" + ta + "," + tb), ["Expo A", "Expo B", "Pipe A", "Web B"]);
  assert.deepEqual(
    (await h.get("cold-calls?" + two + "&status=active")).body.items.map((x) => x.name).sort(),
    ["Expo A", "Expo B", "Web B"],
  );
  // "open" keeps its old meaning (pipeline included) for the dashboard.
  assert.equal((await h.get("cold-calls?" + two + "&status=open")).body.total, 4);
  await h.get("cold-calls?ownerIds=nope", 400);
  await h.get("cold-calls?teamIds=" + ta + ",x", 400);
  const o = (await h.get("cold-calls/options")).body;
  assert.deepEqual(
    o.sourceCounts.filter((x) => ["Expo, Dec", "MULTI web"].includes(x.source)),
    [{ source: "Expo, Dec", n: 2 }, { source: "MULTI web", n: 2 }],
  );
});

test("shortcut counts follow the other filters and replace their own", async () => {
  await h.db.query(
    "UPDATE tenant.cold_calls SET follow_up_at=now()-interval '1 hour',outcome='interested',last_called_at=now() WHERE company_id=$1 AND name='No answer' AND source='FILTERS'",
    [p.companyId],
  );
  const s = async (query) =>
    (await h.get("cold-calls?source=FILTERS&status=all&" + query)).body.shortcuts;
  const all = await s("");
  assert.equal(all.notCalled, 2);
  assert.equal(all.interested, 1);
  assert.ok(all.due >= 1);
  // An outcome filter is replaced by the "not called" shortcut, not added to it.
  assert.equal((await s("outcomes=busy")).notCalled, 2);
  // ...but it narrows the callback shortcuts.
  assert.equal((await s("outcomes=busy")).due, 0);
  // The search stays on.
  assert.equal((await s("q=Never")).notCalled, 1);
  assert.equal((await s("q=Never")).interested, 0);
});
