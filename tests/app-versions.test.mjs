import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";

let h, admin, owner;
const adminReq = (method, path, body) => {
  const r = h
    .api()
    [method]("/admin/api/v1/" + path)
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64));
  return body ? r.send(body) : r;
};
const check = (q) => h.api().get("/api/v1/app/version?" + q);

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  const r = await h.db.query(
    "INSERT INTO platform.users(name,email,role_id,status) SELECT 'Versions admin','versions@example.test',id,'active' FROM platform.roles WHERE key='super_admin' RETURNING id",
  );
  admin = {
    ...owner,
    id: r.rows[0].id,
    pool: "platform",
    companyId: undefined,
    permissions: ["features"],
  };
});
after(() => h?.close());

test("with nothing set, every build carries on; no login is needed to ask", async () => {
  h.state.principal = null;
  const r = (await check("platform=ios&build=1").expect(200)).body;
  assert.deepEqual(r, {
    status: "ok",
    minBuild: 0,
    latestBuild: 0,
    updateUrl: null,
  });
  await check("platform=windows&build=1").expect(400);
  await check("platform=ios&build=abc").expect(400);
});

test("the admin sets minimum and latest builds; older apps are prompted or blocked", async () => {
  h.state.principal = admin;
  const list = (await adminReq("get", "app-versions").expect(200)).body;
  assert.deepEqual(
    list.map((x) => x.platform),
    ["android", "ios"],
  );
  const ios = list.find((x) => x.platform === "ios");
  const saved = (
    await adminReq("post", "app-versions/ios/update", {
      minBuild: 8,
      latestBuild: 9,
      updateUrl: "https://testflight.apple.com/join/ABCDEF",
      version: ios.version,
    }).expect(201)
  ).body;
  assert.equal(saved.minBuild, 8);
  h.state.principal = null;
  assert.equal(
    (await check("platform=ios&build=7").expect(200)).body.status,
    "update_required",
  );
  assert.equal(
    (await check("platform=ios&build=8").expect(200)).body.status,
    "update_available",
  );
  const ok = (await check("platform=ios&build=9").expect(200)).body;
  assert.equal(ok.status, "ok");
  assert.equal(ok.updateUrl, "https://testflight.apple.com/join/ABCDEF");
  // Android is separate and still unset.
  assert.equal(
    (await check("platform=android&build=1").expect(200)).body.status,
    "ok",
  );
  const audit = await h.db.query(
    "SELECT 1 FROM platform.audit_logs WHERE action='app_version.updated' AND after->>'platform'='ios' AND (after->>'minBuild')::int=8",
  );
  assert.equal(audit.rowCount, 1);
});

test("invalid settings, stale versions and non-admins are refused", async () => {
  h.state.principal = admin;
  const ios = (await adminReq("get", "app-versions").expect(200)).body.find(
    (x) => x.platform === "ios",
  );
  const base = {
    minBuild: 8,
    latestBuild: 9,
    updateUrl: null,
    version: ios.version,
  };
  await adminReq("post", "app-versions/ios/update", {
    ...base,
    latestBuild: 5,
  }).expect(400);
  await adminReq("post", "app-versions/ios/update", {
    ...base,
    updateUrl: "http://insecure.example",
  }).expect(400);
  await adminReq("post", "app-versions/ios/update", {
    ...base,
    version: ios.version + 5,
  }).expect(409);
  await adminReq("post", "app-versions/web/update", base).expect(400);
  h.state.principal = owner;
  await adminReq("get", "app-versions").expect(403);
  h.state.principal = { ...admin, permissions: ["co.view"] };
  await adminReq("get", "app-versions").expect(403);
});
