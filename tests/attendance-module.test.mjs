import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
import { AttendanceClock } from "../dist/modules/hr/attendance/attendance.service.js";

// Monday 09:10 in Cairo (on time with the default 09:00 start and 15 minutes grace).
let now = new Date("2026-11-16T07:10:00Z");
let h, owner, agent, agentP, officeP;
const req = (x) => ({ requestId: randomUUID(), ...x });
const modules = (hr, attendance) =>
  h.db.query(
    "UPDATE platform.companies SET hr_enabled=$2,attendance_enabled=$3 WHERE id=$1",
    [owner.companyId, hr, attendance],
  );

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  h.state.principal = owner;
  // A plain sales agent: no "employee" role and no HR roles.
  const a = (
    await h.post("team/invite", {
      name: "Field agent",
      email: "field-agent@example.test",
      roles: ["agent"],
    })
  ).body;
  await h.post(
    "team/activate",
    { token: a.token, password: "Field-agent-pass-2026" },
    200,
  );
  agent = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [a.accountId],
    )
  ).rows[0];
  agentP = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(agent);
  // An office sales agent: offices give agents no Employee role.
  const type = (t) =>
    h.db.query("UPDATE platform.companies SET company_type=$2 WHERE id=$1", [
      owner.companyId,
      t,
    ]);
  const original = (
    await h.db.query(
      "SELECT company_type FROM platform.companies WHERE id=$1",
      [owner.companyId],
    )
  ).rows[0].company_type;
  await type("real_estate_office");
  const o = (
    await h.post("team/invite", {
      name: "Office agent",
      email: "office-agent@example.test",
      roles: ["agent"],
    })
  ).body;
  await h.post(
    "team/activate",
    { token: o.token, password: "Office-agent-pass-2026" },
    200,
  );
  await type(original);
  officeP = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(
    (
      await h.db.query(
        "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
        [o.accountId],
      )
    ).rows[0],
  );
  assert.ok(!(officeP.roles ?? [officeP.role]).includes("employee"));
  h.app.get(AttendanceClock).now = () => now;
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = owner;
});

test("attendance is closed when neither HR nor Attendance is on", async () => {
  await modules(false, false);
  const r = await h.get("attendance/context", 403);
  assert.equal(r.body.code, "attendance_module_disabled");
  h.state.principal = agentP;
  await h.get("attendance/context", 403);
});

test("with HR only, schedules come from HR: nothing is assigned automatically", async () => {
  await modules(true, false);
  h.state.principal = agentP;
  const ctx = (await h.get("attendance/context")).body;
  assert.equal(ctx.attendanceModule, false);
  assert.equal(ctx.shift, null);
  const r = await h.post("attendance/punch", req({ action: "in" }), 400);
  assert.match(r.body.message, /assign a work schedule/);
  // Without the Attendance module an office agent has no Employee role to record with.
  h.state.principal = officeP;
  await h.post("attendance/punch", req({ action: "in" }), 403);
  assert.equal(
    (
      await h.db.query(
        "SELECT count(*)::int AS n FROM tenant.attendance_assignments WHERE company_id=$1",
        [owner.companyId],
      )
    ).rows[0].n,
    0,
  );
});

test("the Attendance module alone lets any agent check in and out with location, without opening HR", async () => {
  await modules(false, true);
  h.state.principal = officeP;
  const ctx = (await h.get("attendance/context")).body;
  assert.equal(ctx.hasSelfRole, true);
  assert.equal(ctx.attendanceModule, true);
  assert.equal(ctx.canCompany, false);
  // A default schedule was created and assigned so the agent can start today.
  assert.equal(ctx.shift.name, "Default");
  assert.equal(ctx.shift.workDate, "2026-11-16");

  const checkIn = (
    await h.post(
      "attendance/punch",
      req({
        action: "in",
        location: { lat: 30.0444196, lng: 31.2357116, accuracy: 12.6 },
      }),
    )
  ).body;
  assert.deepEqual(checkIn.checkInLocation, {
    lat: 30.04442,
    lng: 31.235712,
    accuracy: 13,
  });
  await h.post(
    "attendance/punch",
    req({ action: "in", location: { lat: 91, lng: 0 } }),
    400,
  );
  now = new Date("2026-11-16T15:05:00Z");
  const checkOut = (await h.post("attendance/punch", req({ action: "out" })))
    .body;
  assert.equal(checkOut.checkOutLocation, null);
  assert.ok(checkOut.checkOut);

  const mine = (
    await h.get("attendance/report?view=my&from=2026-11-16&to=2026-11-16")
  ).body;
  assert.equal(mine.items.length, 1);
  assert.equal(mine.items[0].status, "present");
  assert.equal(mine.items[0].checkInLocation.lat, 30.04442);
  // Agents see only their own attendance; HR stays closed.
  await h.get(
    "attendance/report?view=company&from=2026-11-16&to=2026-11-16",
    403,
  );
  await h.get("leave/context", 403);

  // The company admin manages attendance without any HR role.
  h.state.principal = owner;
  const company = (
    await h.get("attendance/report?view=company&from=2026-11-16&to=2026-11-16")
  ).body;
  const row = company.items.find((i) => i.id === checkIn.id);
  assert.equal(row.checkInLocation.accuracy, 13);
  const schedules = (await h.get("attendance/schedules")).body.items;
  assert.equal(schedules.filter((s) => s.name === "Default").length, 1);
  await h.get("leave/context", 403);
  await h.get("hr/employees", 403);
});

test("a Sales Admin follows the company's attendance but cannot change it", async () => {
  await modules(false, true);
  h.state.principal = { ...agentP, roles: ["agent", "sales_admin"] };
  const ctx = (await h.get("attendance/context")).body;
  assert.equal(ctx.canCompany, true);
  assert.equal(ctx.canManage, false);
  const company = (
    await h.get("attendance/report?view=company&from=2026-11-16&to=2026-11-16")
  ).body;
  assert.ok(company.items.some((i) => i.employee === "Office agent"));
  await h.get(
    "attendance/corrections?view=company&status=pending&page=1&limit=25",
  );
  // Schedules, options and settings stay with HR and the company admin.
  await h.get("attendance/schedules", 403);
  await h.get("attendance/settings", 403);
  // A plain agent still cannot.
  h.state.principal = agentP;
  await h.get(
    "attendance/report?view=company&from=2026-11-16&to=2026-11-16",
    403,
  );
});

test("signed-in users see the company's Attendance module flag", async () => {
  const token = "e_" + "ab".repeat(32);
  await h.db.query(
    "INSERT INTO platform.company_employee_sessions(digest,account_id,expires_at) VALUES(encode(sha256(convert_to($1,'UTF8')),'hex'),$2,now()+interval '1 hour')",
    [token, agent.id],
  );
  const session = await new SessionService(h.database, {
    consume: async () => true,
  }).resolveEmployee(token);
  assert.equal(session.company.attendanceEnabled, true);
  assert.equal(session.company.hrEnabled, false);
});
