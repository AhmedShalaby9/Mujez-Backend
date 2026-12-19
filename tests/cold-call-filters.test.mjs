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
