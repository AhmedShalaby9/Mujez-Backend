import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";

let h, p;
before(async () => {
  h = await tenantHarness();
  p = h.principals[0];
  p.company = { type: "brokerage" };
  h.state.principal = p;
});
after(() => h?.close());

test("cold calls: overdue callbacks first, then never called, then the rest", async () => {
  let n = 0;
  const add = (name, o = {}) =>
    h.db.query(
      `INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source,outcome,last_called_at,follow_up_at,created_at)
       VALUES($1,$2,$3,$4,$4,'ORDER',$5,$6,now()+make_interval(hours=>$7::int),now()-make_interval(days=>$8::int))`,
      [p.companyId, name, "+2010977000" + ++n, p.id, o.outcome ?? null, o.outcome ? new Date() : null, o.fu ?? null, o.age ?? 0],
    );
  await add("Called, callback tomorrow", { outcome: "busy", fu: 24, age: 9 });
  await add("Called, no callback", { outcome: "no_answer", age: 0 });
  await add("Never called, old", { age: 5 });
  await add("Overdue 1h", { outcome: "callback", fu: -1, age: 1 });
  await add("Never called, new", { age: 0 });
  await add("Overdue 5h", { outcome: "busy", fu: -5, age: 2 });
  const r = await h.get("cold-calls?source=ORDER&status=all");
  assert.deepEqual(
    r.body.items.map((x) => x.name),
    [
      "Overdue 5h",
      "Overdue 1h",
      "Never called, new",
      "Never called, old",
      "Called, callback tomorrow",
      "Called, no callback",
    ],
  );
});

test("leads: New Lead first, newest first within each group", async () => {
  let n = 0;
  const lead = (name, status, age) =>
    h.db.query(
      `INSERT INTO tenant.leads(id,company_id,public_id,name,phone,segment,want,source,owner_user_id,brokerage_status,created_at,stage_changed_at,assigned_at)
       VALUES($1,$2,$3,$4,$5,'res',$6,'manual',$7,$8,now()-make_interval(days=>$9::int),now(),now())`,
      [randomUUID(), p.companyId, "L-ORD" + ++n, { en: name, ar: name }, "+2010966000" + n, { en: "ORDERTEST", ar: "" }, p.id, status, age],
    );
  await lead("Potential, newest", "potential", 0);
  await lead("New, old", "new_lead", 6);
  await lead("Hot, middle", "hot_case", 3);
  await lead("New, newer", "new_lead", 1);
  const r = await h.get("leads?q=ORDERTEST");
  assert.deepEqual(
    r.body.items.map((x) => x.name.en),
    ["New, newer", "New, old", "Potential, newest", "Hot, middle"],
  );
});

test("a contact given back as Not interested counts as not called again", async () => {
  await h.db.query(
    `INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source,outcome,last_called_at,history_from,created_at)
     VALUES($1,'Fresh again','+201097700099',$2,$2,'ORDER2',NULL,now()-interval '2 days',now()-interval '1 day',now()-interval '9 days'),
           ($1,'Called, no outcome','+201097700098',$2,$2,'ORDER2',NULL,now()-interval '1 hour',now()-interval '1 day',now()-interval '1 day'),
           ($1,'Switched off','+201097700097',$2,$2,'ORDER2','switched_off',now(),NULL,now())`,
    [p.companyId, p.id],
  );
  const r = await h.get("cold-calls?source=ORDER2&status=all");
  // Called before the give-back, so it starts over at the top.
  assert.equal(r.body.items[0].name, "Fresh again");
  assert.equal(r.body.shortcuts.notCalled, 1);
  assert.deepEqual(
    (await h.get("cold-calls?source=ORDER2&status=all&outcomes=none")).body.items.map((x) => x.name),
    ["Fresh again"],
  );
});
