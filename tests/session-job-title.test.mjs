import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";

let h, owner;
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
});
after(async () => h?.close());

test("the session carries the job title HR set on the employee, or null", async () => {
  h.state.principal = owner;
  const invite = (
    await h.post("team/invite", {
      name: "Title Person",
      email: "title.person@example.test",
      role: "senior",
    })
  ).body;
  await h.post(
    "team/activate",
    { token: invite.token, password: "job-title-fixture-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [invite.accountId],
    )
  ).rows[0];
  const person = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
  h.state.principal = person;
  let s = (await h.get("auth/session")).body;
  assert.equal(s.jobTitle, null, "no title yet");
  assert.equal(s.id, person.id);
  await h.db.query(
    "UPDATE tenant.hr_employees SET job_title='  Senior Property Consultant ' WHERE user_id=$1",
    [person.id],
  );
  s = (await h.get("auth/session")).body;
  assert.equal(s.jobTitle, "Senior Property Consultant");
  // A blank title counts as none.
  await h.db.query(
    "UPDATE tenant.hr_employees SET job_title='   ' WHERE user_id=$1",
    [person.id],
  );
  assert.equal((await h.get("auth/session")).body.jobTitle, null);
});
