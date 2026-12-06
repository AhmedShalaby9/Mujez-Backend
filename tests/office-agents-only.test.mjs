import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tenantHarness } from "./tenant-harness.mjs";

let h, owner;
const roleOf = async (userId) =>
  (
    await h.db.query(
      `SELECT r.key,u.roles_version,
        ARRAY(SELECT x.key FROM tenant.user_additional_roles ar JOIN tenant.roles x ON x.company_id=ar.company_id AND x.id=ar.role_id WHERE ar.company_id=u.company_id AND ar.user_id=u.id ORDER BY x.key) AS extra
       FROM tenant.users u JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id WHERE u.company_id=$1 AND u.id=$2`,
      [owner.companyId, userId],
    )
  ).rows[0];
const setType = (type) =>
  h.db.query("UPDATE platform.companies SET company_type=$2 WHERE id=$1", [
    owner.companyId,
    type,
  ]);
async function invite(name, roles) {
  const r = (
    await h.post("team/invite", {
      name,
      email: name + "@example.test",
      roles,
    })
  ).body;
  return (
    await h.db.query(
      "SELECT user_id FROM platform.company_employee_accounts WHERE id=$1",
      [r.accountId],
    )
  ).rows[0].user_id;
}

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  h.state.principal = owner;
});
after(() => h?.close());

test("migration 096 turns office team leads into agents and leaves brokerages alone", async () => {
  // Team leads as they could be created before offices lost the role.
  const lead = await invite("legacylead", ["team_lead"]);
  const both = await invite("legacyboth", ["agent", "team_lead"]);
  const agent = await invite("plainagent", ["agent"]);
  await setType("real_estate_office");
  const before = await roleOf(lead);
  const sql = await readFile(
    new URL(
      "../database/migrations/096_office_agents_only.sql",
      import.meta.url,
    ),
    "utf8",
  );
  await h.db.exec(sql);
  const after = await roleOf(lead);
  assert.equal(after.key, "agent");
  assert.deepEqual(
    after.extra,
    before.extra.filter((k) => k !== "team_lead"),
  );
  assert.equal(after.roles_version, before.roles_version + 1);
  const mixed = await roleOf(both);
  assert.equal(mixed.key, "agent");
  assert.equal(mixed.extra.includes("team_lead"), false);
  assert.equal(mixed.extra.includes("agent"), false);
  const untouched = await roleOf(agent);
  assert.equal(untouched.key, "agent");

  // A brokerage keeps its team leads.
  await setType("brokerage");
  const broker = await invite("brokerlead", ["team_lead"]);
  await h.db.exec(sql);
  assert.equal((await roleOf(broker)).key, "team_lead");
});
