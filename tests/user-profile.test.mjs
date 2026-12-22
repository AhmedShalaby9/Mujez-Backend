import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
let h, owner, me, colleague;
const PASSWORD = "profile-fixture-password-A1";
async function staff(name) {
  const invite = (
    await h.post("team/invite", {
      name,
      email: name.toLowerCase() + "@profile.test",
      role: "agent",
    })
  ).body;
  await h.post(
    "team/activate",
    { token: invite.token, password: PASSWORD },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [invite.accountId],
    )
  ).rows[0];
  return new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
}
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  Buffer.alloc(64, 7),
]);
const upload = (buf, status = 201, name = "me.png") =>
  h
    .api()
    .post("/api/v1/me/profile/photo")
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64))
    .attach("file", buf, { filename: name, contentType: "image/png" })
    .expect(status);
const raw = (path, status = 200) =>
  h
    .api()
    .get("/api/v1/" + path)
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64))
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    })
    .expect(status);
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  me = await staff("Profiled");
  colleague = await staff("Colleague");
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = me;
});
test("a staff member edits their name, phone, birth date and gender, kept in step with HR and their login", async () => {
  h.state.principal = me;
  const start = (await h.get("me/profile")).body;
  assert.equal(start.canEdit, true);
  assert.equal(start.email, "profiled@profile.test");
  const saved = (
    await h.post(
      "me/profile",
      {
        name: "  Profiled Person  ",
        phone: "01012345678",
        birthDate: "1995-04-21",
        gender: "female",
      },
      201,
    )
  ).body;
  assert.deepEqual(
    {
      name: saved.name,
      phone: saved.phone,
      birthDate: saved.birthDate,
      gender: saved.gender,
      email: saved.email,
    },
    {
      name: "Profiled Person",
      phone: "+201012345678",
      birthDate: "1995-04-21",
      gender: "female",
      email: "profiled@profile.test",
    },
  );
  const hr = (
    await h.db.query(
      "SELECT name,phone FROM tenant.hr_employees WHERE user_id=$1",
      [me.id],
    )
  ).rows[0];
  assert.deepEqual(hr, { name: "Profiled Person", phone: "+201012345678" });
  const account = (
    await h.db.query(
      "SELECT name FROM platform.company_employee_accounts WHERE user_id=$1",
      [me.id],
    )
  ).rows[0];
  assert.equal(account.name, "Profiled Person");
  // Clearing optional fields.
  const cleared = (
    await h.post("me/profile", {
      name: "Profiled Person",
      phone: "",
      birthDate: null,
      gender: null,
    })
  ).body;
  assert.equal(cleared.phone, null);
  assert.equal(cleared.birthDate, null);
  assert.equal(cleared.gender, null);
});
test("the profile shows work info set by the admin: team, reports to, employee ID and joined", async () => {
  h.state.principal = me;
  const before = (await h.get("me/profile")).body;
  assert.equal(before.team, null);
  assert.match(before.joinedAt, /^\d{4}-\d{2}-\d{2}$/);
  const team = (
    await h.db.query(
      "INSERT INTO tenant.teams(company_id,name,lead_user_id) VALUES($1,'Alpha',$2) RETURNING id",
      [me.companyId, colleague.id],
    )
  ).rows[0].id;
  await h.db.query("UPDATE tenant.users SET team_id=$3 WHERE company_id=$1 AND id=$2", [me.companyId, me.id, team]);
  await h.db.query(
    "UPDATE tenant.hr_employees SET joining_date='2024-03-01' WHERE company_id=$1 AND user_id=$2",
    [me.companyId, me.id],
  );
  const p = (await h.get("me/profile")).body;
  assert.equal(p.team, "Alpha");
  assert.equal(p.reportsTo, "Colleague");
  const hr = (await h.db.query("SELECT employee_code FROM tenant.hr_employees WHERE company_id=$1 AND user_id=$2", [me.companyId, me.id])).rows[0];
  if (hr) {
    assert.equal(p.employeeCode, hr.employee_code);
    assert.equal(p.joinedAt, "2024-03-01");
  }
  // The team leader does not report to themselves.
  h.state.principal = colleague;
  await h.db.query("UPDATE tenant.users SET team_id=$3 WHERE company_id=$1 AND id=$2", [me.companyId, colleague.id, team]);
  assert.equal((await h.get("me/profile")).body.reportsTo, null);
  await h.db.query("UPDATE tenant.users SET team_id=NULL WHERE company_id=$1 AND id=ANY($2)", [me.companyId, [me.id, colleague.id]]);
});

test("the login email changes only with the current password and must be free", async () => {
  h.state.principal = me;
  const body = { name: "Profiled Person", email: "New.Me@Profile.test" };
  await h.post("me/profile", body, 400);
  await h.post(
    "me/profile",
    { ...body, currentPassword: "wrong-password" },
    400,
  );
  await h.post(
    "me/profile",
    { ...body, email: "colleague@profile.test", currentPassword: PASSWORD },
    409,
  );
  const saved = (
    await h.post("me/profile", { ...body, currentPassword: PASSWORD })
  ).body;
  assert.equal(saved.email, "new.me@profile.test");
  const rows = (
    await h.db.query(
      "SELECT (SELECT email FROM platform.company_employee_accounts WHERE user_id=$1) AS login,(SELECT email FROM tenant.users WHERE id=$1) AS crm,(SELECT email FROM tenant.hr_employees WHERE user_id=$1) AS hr",
      [me.id],
    )
  ).rows[0];
  assert.deepEqual(rows, {
    login: "new.me@profile.test",
    crm: "new.me@profile.test",
    hr: "new.me@profile.test",
  });
  // A refused email leaves nothing half-changed.
  const before = (await h.get("me/profile")).body;
  await h.post(
    "me/profile",
    {
      name: "Should Not Save",
      email: "colleague@profile.test",
      currentPassword: PASSWORD,
    },
    409,
  );
  assert.equal((await h.get("me/profile")).body.name, before.name);
});
test("invalid values are refused", async () => {
  h.state.principal = me;
  for (const bad of [
    { name: "X" },
    { name: "Okay Name", phone: "not a phone" },
    { name: "Okay Name", birthDate: "2999-01-01" },
    { name: "Okay Name", birthDate: "1990-02-31" },
    { name: "Okay Name", gender: "other" },
    { name: "Okay Name", email: "not-an-email" },
  ])
    await h.post("me/profile", bad, 400);
});
test("the company admin reads but cannot edit their profile here", async () => {
  h.state.principal = owner;
  const p = (await h.get("me/profile")).body;
  assert.equal(p.canEdit, false);
  await h.post("me/profile", { name: "Owner Renamed" }, 403);
  await upload(png, 403);
});
test("a profile photo is uploaded, shown to colleagues, replaced and removed", async () => {
  h.state.principal = me;
  await upload(Buffer.from("definitely not an image at all"), 400, "x.png");
  const withPhoto = (await upload(png)).body;
  assert.equal(withPhoto.hasAvatar, true);
  const mine = await raw("me/profile/photo");
  assert.equal(mine.headers["content-type"], "image/png");
  assert.equal(mine.body.equals(png), true);
  h.state.principal = colleague;
  assert.equal((await raw(`users/${me.id}/photo`)).body.equals(png), true);
  await raw(`users/${colleague.id}/photo`, 404);
  h.state.principal = me;
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(40, 1),
  ]);
  await upload(jpeg, 201, "me.jpg");
  assert.equal(
    (await raw("me/profile/photo")).headers["content-type"],
    "image/jpeg",
  );
  // Large phone photos are fine up to 20 MB; anything bigger is refused.
  const big = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024, 3)]);
  assert.equal((await upload(big)).body.hasAvatar, true);
  await upload(Buffer.concat([png, Buffer.alloc(20 * 1024 * 1024, 3)]), 413);
  const removed = (await h.post("me/profile/photo/remove", {})).body;
  assert.equal(removed.hasAvatar, false);
  await raw("me/profile/photo", 404);
});
