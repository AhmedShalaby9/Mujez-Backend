import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { SessionService } from "../dist/common/auth/session.service.js";
import { AttendanceClock } from "../dist/modules/hr/attendance/attendance.service.js";
import {
  coordinatesFromMapsUrl,
  resolveMapsUrl,
  distanceFromSite,
} from "../dist/modules/hr/attendance/attendance-site.js";

// The building from the user's link (Mandarin Koueider, New Cairo).
const LINK =
  "https://www.google.com/maps/place/Mandarin+kouider+%D9%85%D8%A7%D9%86%D8%AF%D8%B1%D9%8A%D9%86+%D9%82%D9%88%D9%8A%D8%AF%D8%B1%E2%80%AD/@30.0259099,31.4626732,3a,75y,90t/data=!3m8!1e2!3m6!1sCIHM0ogKEICAgIDnntfIeQ!2e10!3e12!4m7!3m6!1s0x14582328eb41b9f7:0x1975f850cb1a3623!8m2!3d30.0259099!4d31.4626732!10e5?entry=ttu";
const C = { lat: 30.0259099, lng: 31.4626732 };
// A square about 66 m x 58 m around it.
const POLY = [
  { lat: C.lat + 0.0003, lng: C.lng - 0.0003 },
  { lat: C.lat + 0.0003, lng: C.lng + 0.0003 },
  { lat: C.lat - 0.0003, lng: C.lng + 0.0003 },
  { lat: C.lat - 0.0003, lng: C.lng - 0.0003 },
];
let h, owner, staffP, schedule;
let now = new Date("2026-11-16T07:05:00Z"); // 09:05 Cairo
let day = 16;
const b = (x) => ({ requestId: randomUUID(), ...x });
const punch = (location, status = 201) =>
  h.post(
    "attendance/punch",
    b({ action: "in", ...(location ? { location } : {}) }),
    status,
  );
const clearToday = async () => {
  const d = `2026-11-${day}`;
  await h.db.query(
    "DELETE FROM tenant.attendance_events WHERE record_id IN (SELECT id FROM tenant.attendance_records WHERE work_date=$1)",
    [d],
  );
  await h.db.query("DELETE FROM tenant.attendance_records WHERE work_date=$1", [d]);
};
before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  owner.permissions.push("team.read", "team.manage");
  const a = (
    await h.post("team/invite", {
      name: "GeoStaff",
      email: "geostaff@geo.test",
      roles: ["agent", "employee"],
    })
  ).body;
  await h.post(
    "team/activate",
    { token: a.token, password: "geo-fixture-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [a.accountId],
    )
  ).rows[0];
  staffP = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
  h.app.get(AttendanceClock).now = () => now;
  schedule = (
    await h.post(
      "attendance/schedules",
      b({
        name: "Office",
        workdays: [0, 1, 2, 3, 4, 5, 6],
        startMinute: 540,
        endMinute: 1020,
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

test("a Google Maps place link is read to the place's own pin and name", () => {
  const r = coordinatesFromMapsUrl(LINK);
  assert.equal(r.lat, 30.0259099);
  assert.equal(r.lng, 31.4626732);
  assert.match(r.label, /Mandarin kouider/);
  assert.deepEqual(
    {
      ...coordinatesFromMapsUrl("https://maps.google.com/?q=30.1,31.2"),
      label: null,
    },
    { lat: 30.1, lng: 31.2, label: null },
  );
  assert.equal(
    coordinatesFromMapsUrl("https://www.google.com/maps/place/Somewhere"),
    null,
  );
  assert.equal(coordinatesFromMapsUrl("not a link"), null);
});

test("short links are followed only on Google Maps hosts", async () => {
  const fake = async (url) => ({
    headers: { get: () => (url.includes("goo.gl") ? LINK : null) },
  });
  const r = await resolveMapsUrl("https://maps.app.goo.gl/abc123", fake);
  assert.equal(r.lat, 30.0259099);
  let called = false;
  const spy = async () => {
    called = true;
    return { headers: { get: () => LINK } };
  };
  assert.equal(
    await resolveMapsUrl("https://evil.example.com/redirect", spy),
    null,
  );
  assert.equal(await resolveMapsUrl("http://maps.app.goo.gl/abc", spy), null);
  assert.equal(called, false);
});

test("distance from the site: zero inside the outline, metres outside it", () => {
  const site = { ...C, polygon: POLY, radiusM: 100, marginM: 50 };
  assert.equal(distanceFromSite(site, C), 0);
  // ~111 m north of the centre is ~78 m beyond the north edge.
  const d = distanceFromSite(site, { lat: C.lat + 0.001, lng: C.lng });
  assert.ok(d > 70 && d < 85, String(d));
  const circle = { ...C, polygon: null, radiusM: 100, marginM: 50 };
  assert.equal(
    distanceFromSite(circle, { lat: C.lat + 0.0005, lng: C.lng }),
    0,
  );
});

test("only managers set the location; a strict mode needs a site", async () => {
  h.state.principal = staffP;
  await h.post("attendance/location", b({ mode: "flag", site: { ...C } }), 403);
  h.state.principal = owner;
  await h.post("attendance/location", b({ mode: "block" }), 400);
  await h.post(
    "attendance/location",
    b({ mode: "flag", site: { ...C, polygon: [C, C] } }),
    400,
  );
});

test("flag mode records check-ins outside the area; block mode refuses them", async () => {
  h.state.principal = owner;
  const saved = (
    await h.post(
      "attendance/location",
      b({
        mode: "flag",
        site: {
          ...C,
          polygon: POLY,
          marginM: 50,
          label: "Mandarin Koueider",
          sourceUrl: LINK,
        },
      }),
    )
  ).body;
  assert.equal(saved.mode, "flag");
  assert.equal(saved.site.polygon.length, 4);

  // Flag: a check-in 1 km away is accepted and marked outside.
  h.state.principal = staffP;
  const far = { lat: C.lat + 0.009, lng: C.lng, accuracy: 20 };
  const flagged = (await punch(far)).body;
  assert.equal(flagged.checkInOutside, true);
  assert.ok(flagged.checkInDistanceM > 900);

  // Block: outside, inaccurate, faked or missing locations are refused.
  await clearToday();
  h.state.principal = owner;
  await h.post(
    "attendance/location",
    b({ mode: "block", site: { ...C, polygon: POLY, marginM: 50 } }),
  );
  h.state.principal = staffP;
  assert.equal((await h.get("attendance/context")).body.locationMode, "block");
  assert.equal((await punch(far, 400)).body.code, "outside_site");
  assert.equal(
    (await punch({ ...C, accuracy: 400 }, 400)).body.code,
    "location_inaccurate",
  );
  assert.equal(
    (await punch({ ...C, accuracy: 10, mocked: true }, 400)).body.code,
    "location_mocked",
  );
  assert.equal((await punch(null, 400)).body.code, "location_required");
  // Inside the building (or within the margin) works.
  const ok = (await punch({ lat: C.lat + 0.0006, lng: C.lng, accuracy: 25 }))
    .body;
  assert.equal(ok.checkInOutside, false);
  assert.ok(ok.checkInDistanceM <= 50);

  // The report shows what the check found.
  h.state.principal = owner;
  const rep = (
    await h.get("attendance/report?view=company&from=2026-11-16&to=2026-11-16")
  ).body.items.find((x) => x.checkIn);
  assert.equal(rep.checkInOutside, false);
  // Off: nothing is checked any more.
  await h.post("attendance/location", b({ mode: "off", site: { ...C } }));
  await clearToday();
  h.state.principal = staffP;
  const free = (await punch(far)).body;
  assert.equal(free.checkInOutside, null);
});
