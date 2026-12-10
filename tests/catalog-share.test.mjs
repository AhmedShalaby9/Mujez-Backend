import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";

let h, admin, owner, developer, compound, unit;
const req = (b = {}) => ({
  requestId: randomUUID(),
  name: { en: "Record", ar: "سجل" },
  status: "selling",
  data: {},
  ...b,
});
const page = (token) => h.api().get(`/api/v1/shared/catalog/${token}`);

before(async () => {
  h = await tenantHarness();
  [owner] = h.principals;
  const r = await h.db.query(
    "INSERT INTO platform.users(name,email,role_id,status) SELECT 'Catalog admin','share-admin@example.test',id,'active' FROM platform.roles WHERE key='super_admin' RETURNING id",
  );
  admin = {
    ...owner,
    id: r.rows[0].id,
    pool: "platform",
    companyId: undefined,
    permissions: ["co.view", "co.create"],
  };
  await h.db.exec(
    "UPDATE platform.companies SET status='active';UPDATE platform.subscriptions SET status='active'",
  );
  h.state.principal = admin;
  developer = (
    await h.post(
      "catalog/developers",
      req({ name: { en: "Sunrise Developments", ar: "صن رايز" } }),
    )
  ).body;
  compound = (
    await h.post(
      "catalog/compounds",
      req({
        parentId: developer.id,
        name: { en: "Palm Hills West", ar: "بالم هيلز ويست" },
        data: {
          location: { en: "6th of October", ar: "6 أكتوبر" },
          cover: "https://cdn.example.test/compound.jpg",
        },
      }),
    )
  ).body;
  unit = (
    await h.post(
      "catalog/units",
      req({
        parentId: compound.id,
        status: "available",
        name: { en: "Villa A12", ar: "فيلا A12" },
        priceMinor: "1250000000",
        area: 240,
        bedrooms: 4,
        data: {
          type: "villa",
          listing: "resale",
          description: {
            en: "Corner villa with garden",
            ar: "فيلا كورنر بحديقة",
          },
          photos: ["https://cdn.example.test/a.jpg"],
          paymentPlans: [
            { name: { en: "Plan", ar: "خطة" }, years: 6, downPercent: 10 },
          ],
        },
      }),
    )
  ).body;
  // Internal fields as stored on production, plus a link the page must not render.
  await h.db.query(
    `UPDATE platform.catalog_items SET data=data||'{"reference":{"code":"INTERNAL-REF-77"},"seller":{"name":"Private Seller","phone":"+201001112223"},"brochure":"javascript:alert(1)"}'::jsonb WHERE id=$1`,
    [unit.id],
  );
});
after(() => h?.close());

test("anyone who can read the catalog gets one reusable link per record and language", async () => {
  h.state.principal = owner;
  const a = (await h.post(`catalog/units/${unit.id}/share`, { lang: "ar" }))
    .body;
  assert.match(a.token, /^[A-Za-z0-9_-]{24}$/);
  assert.match(a.url, new RegExp(`/api/v1/shared/catalog/${a.token}$`));
  assert.equal(
    (await h.post(`catalog/units/${unit.id}/share`, { lang: "ar" })).body.token,
    a.token,
  );
  assert.notEqual(
    (await h.post(`catalog/units/${unit.id}/share`, { lang: "en" })).body.token,
    a.token,
  );
  // Wrong kind and unknown ids are refused; no catalog permission, no link.
  await h.post(`catalog/compounds/${unit.id}/share`, {}, 404);
  await h.post(`catalog/units/${randomUUID()}/share`, {}, 404);
  h.state.principal = { ...owner, permissions: [] };
  await h.post(`catalog/units/${unit.id}/share`, {}, 403);
});

test("the public page shows the listing with a WhatsApp preview and never the seller or references", async () => {
  h.state.principal = owner;
  const { token } = (
    await h.post(`catalog/units/${unit.id}/share`, { lang: "en" })
  ).body;
  h.state.principal = null;
  const res = await page(token).expect(200);
  const html = res.text;
  assert.match(res.headers["content-type"], /text\/html/);
  assert.match(html, /<meta property="og:title" content="Villa A12">/);
  assert.match(
    html,
    /<meta property="og:image" content="https:\/\/cdn\.example\.test\/a\.jpg">/,
  );
  assert.match(html, /EGP 12,500,000/);
  assert.match(html, /Palm Hills West/);
  assert.match(html, /Corner villa with garden/);
  assert.match(html, /6 years · 10% down payment/);
  for (const secret of [
    "Private Seller",
    "+201001112223",
    "INTERNAL-REF-77",
    "javascript:",
  ])
    assert.ok(!html.includes(secret), `leaked ${secret}`);
  const opens = (
    await h.db.query(
      "SELECT opens FROM platform.catalog_shares WHERE token=$1",
      [token],
    )
  ).rows[0].opens;
  assert.equal(opens, 1);
});

test("a compound link lists its available units; a developer link lists its compounds", async () => {
  h.state.principal = owner;
  const co = (
    await h.post(`catalog/compounds/${compound.id}/share`, { lang: "ar" })
  ).body;
  const dev = (
    await h.post(`catalog/developers/${developer.id}/share`, { lang: "ar" })
  ).body;
  h.state.principal = null;
  const coHtml = (await page(co.token).expect(200)).text;
  assert.match(coHtml, /dir="rtl"/);
  assert.match(coHtml, /فيلا A12/);
  assert.match(coHtml, /الوحدات المتاحة/);
  const devHtml = (await page(dev.token).expect(200)).text;
  assert.match(devHtml, /بالم هيلز ويست/);
});

test("links stop working when the record is archived or the company is inactive; bad tokens are 404", async () => {
  h.state.principal = owner;
  const { token } = (
    await h.post(`catalog/compounds/${compound.id}/share`, { lang: "en" })
  ).body;
  h.state.principal = null;
  await page("x".repeat(30)).expect(404);
  await page("../../etc/passwd").expect(404);
  await h.db.query(
    "UPDATE platform.companies SET status='suspended' WHERE id=$1",
    [owner.companyId],
  );
  assert.match((await page(token).expect(404)).text, /no longer available/);
  await h.db.query(
    "UPDATE platform.companies SET status='active' WHERE id=$1",
    [owner.companyId],
  );
  await page(token).expect(200);
  await h.db.query(
    "UPDATE platform.catalog_items SET archived_at=now() WHERE id=$1",
    [compound.id],
  );
  await page(token).expect(404);
});
