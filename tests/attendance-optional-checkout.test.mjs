import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
import { AttendanceClock } from "../dist/modules/hr/attendance/attendance.service.js";
let h, owner, staffP, otherP, schedule;
let now = new Date("2026-11-16T09:10:00Z"); // 11:10 Cairo
const b = (x) => ({ requestId: randomUUID(), ...x });
async function invite(name) {
  h.state.principal = owner;
  const a = (
    await h.post("team/invite", {
      name,
      email: name + "@checkout.test",
      roles: ["agent", "employee"],
    })
  ).body;
  await h.post(
    "team/activate",
    { token: a.token, password: "checkout-fixture-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [a.accountId],
    )
  ).rows[0];
  return new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
}
const record = async (p, date) =>
  (
    await h.db.query(
      "SELECT r.check_out,r.check_out_auto FROM tenant.attendance_records r JOIN tenant.hr_employees e ON e.company_id=r.company_id AND e.id=r.employee_id WHERE e.user_id=$1 AND r.work_date=$2",
      [p.id, date],
    )
  ).rows[0];
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  staffP = await invite("OptionalStaff");
  otherP = await invite("RequiredStaff");
  h.app.get(AttendanceClock).now = () => now;
  h.state.principal = owner;
  // 11:00 to 20:00, every day.
  schedule = (
    await h.post(
      "attendance/schedules",
      b({
        name: "Eleven to eight",
        workdays: [0, 1, 2, 3, 4, 5, 6],
        startMinute: 660,
        endMinute: 1200,
      }),
    )
  ).body;
  await h.post(
    "attendance/assignments",
    b({
      scheduleId: schedule.id,
      scheduleVersion: schedule.version,
      target: "all",
      effectiveFrom: "2026-11-16",
    }),
  );
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = owner;
});
test("check-out is required by default and only managers change the setting", async () => {
  {
    const st = (await h.get("attendance/settings")).body;
    assert.equal(st.checkoutRequired, true);
    assert.equal(st.version, 0);
    assert.equal(st.location.mode, "off");
  }
  h.state.principal = staffP;
  await h.post("attendance/settings", b({ checkoutRequired: false }), 403);
  h.state.principal = owner;
  await h.post("attendance/settings", b({ checkoutRequired: "no" }), 400);
});
test("with check-out required, a day left open blocks the next check-in (unchanged)", async () => {
  now = new Date("2026-11-16T09:10:00Z");
  h.state.principal = otherP;
  await h.post("attendance/punch", b({ action: "in" }));
  now = new Date("2026-11-17T09:05:00Z");
  await h.post("attendance/punch", b({ action: "in" }), 409);
  const day = (
    await h.get("attendance/report?view=my&from=2026-11-16&to=2026-11-16")
  ).body.items[0];
  assert.equal(day.missingCheckout, true);
  assert.equal(day.workedMinutes, 0);
  // Close it so it does not affect the next test.
  await h.db.query(
    "UPDATE tenant.attendance_records SET check_out='2026-11-16T18:00:00Z' WHERE check_out IS NULL",
  );
});
test("with check-out optional, the next check-in closes the day at the shift end, marked automatic", async () => {
  h.state.principal = owner;
  const saved = (
    await h.post("attendance/settings", b({ checkoutRequired: false }))
  ).body;
  assert.equal(saved.checkoutRequired, false);
  now = new Date("2026-11-16T09:10:00Z");
  h.state.principal = staffP;
  await h.post("attendance/punch", b({ action: "in" }));
  // Same day, before 20:00: still open (can check out if they want).
  now = new Date("2026-11-16T15:00:00Z");
  assert.ok((await h.get("attendance/context")).body.openRecord);
  // Next morning: the card is ready to check in, nothing is open.
  now = new Date("2026-11-17T09:00:00Z");
  const ctx = (await h.get("attendance/context")).body;
  assert.equal(ctx.checkoutRequired, false);
  assert.equal(ctx.openRecord, null);
  await h.post("attendance/punch", b({ action: "in" }));
  const day1 = await record(staffP, "2026-11-16");
  assert.equal(
    new Date(day1.check_out).toISOString(),
    "2026-11-16T18:00:00.000Z",
  ); // 20:00 Cairo
  assert.equal(day1.check_out_auto, true);
  const rep = (
    await h.get("attendance/report?view=my&from=2026-11-16&to=2026-11-17")
  ).body.items;
  const d1 = rep.find((x) => x.date === "2026-11-16");
  assert.equal(d1.missingCheckout, false);
  assert.equal(d1.workedMinutes, 530); // 11:10 to 20:00
  assert.equal(d1.checkOutAuto, true);
  // Today is still open and can be checked out by hand.
  now = new Date("2026-11-17T17:00:00Z");
  await h.post("attendance/punch", b({ action: "out" }));
  assert.equal((await record(staffP, "2026-11-17")).check_out_auto, false);
});
