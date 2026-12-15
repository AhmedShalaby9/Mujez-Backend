import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";

let h, p, other, admin;
const adminReq = (method, path, body) => {
  const r = h
    .api()
    [method]("/admin/api/v1/" + path)
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64));
  return body ? r.send(body) : r;
};
async function seedProject(companyId, code) {
  return (
    await h.db.query(
      `INSERT INTO tenant.projects(company_id,code,name,developer,location,segment) VALUES($1,$2,'{"en":"p","ar":"p"}','{"en":"d","ar":"d"}','{"en":"l","ar":"l"}','res') RETURNING id`,
      [companyId, code],
    )
  ).rows[0].id;
}
before(async () => {
  h = await tenantHarness();
  [p, other] = h.principals;
  const r = await h.db.query(
    "INSERT INTO platform.users(name,email,role_id,status) SELECT 'Integrations admin','integrations-admin@example.test',id,'active' FROM platform.roles WHERE key='super_admin' RETURNING id",
  );
  admin = {
    ...p,
    id: r.rows[0].id,
    pool: "platform",
    companyId: undefined,
    permissions: ["integrations"],
  };
});
after(() => h?.close());

test("configuring a Meta connection accepts an active project that belongs to the same company", async () => {
  h.state.principal = admin;
  const projectId = await seedProject(p.companyId, "PRJ-CONN-1");
  const r = await adminReq("post", "integrations/meta/connections", {
    companyId: p.companyId,
    pageId: "page-conn-1",
    pageAccessToken: "token-conn-1",
    projectId,
  }).expect(201);
  assert.equal(r.body.project_id, projectId);
  const listed = (await adminReq("get", "integrations/meta/connections").expect(200))
    .body;
  assert.equal(
    listed.find((c) => c.page_id === "page-conn-1").project_id,
    projectId,
  );
});

test("configuring a Meta connection rejects a project from a different company", async () => {
  h.state.principal = admin;
  const projectId = await seedProject(other.companyId, "PRJ-CONN-2");
  await adminReq("post", "integrations/meta/connections", {
    companyId: p.companyId,
    pageId: "page-conn-2",
    pageAccessToken: "token-conn-2",
    projectId,
  }).expect(400);
});

test("configuring a Meta connection rejects an archived project", async () => {
  h.state.principal = admin;
  const projectId = await seedProject(p.companyId, "PRJ-CONN-3");
  await h.db.query("UPDATE tenant.projects SET archived_at=now() WHERE id=$1", [
    projectId,
  ]);
  await adminReq("post", "integrations/meta/connections", {
    companyId: p.companyId,
    pageId: "page-conn-3",
    pageAccessToken: "token-conn-3",
    projectId,
  }).expect(400);
});
