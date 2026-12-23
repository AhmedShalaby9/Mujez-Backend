import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { tenantHarness } from "./tenant-harness.mjs";

let h, owner, other, admin, card;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(32, 3)]);
const cookie = "__Host-mujez_session=" + "a".repeat(64);
const page = (path) => h.api().get(path);

before(async () => {
  h = await tenantHarness();
  [owner, other] = h.principals;
  await h.db.query("UPDATE platform.companies SET company_type='brokerage' WHERE id=$1", [owner.companyId]);
  await h.db.query("UPDATE tenant.users SET name='Omar Khaled',phone='+201005550142' WHERE id=$1", [owner.id]);
  const r = await h.db.query(
    "INSERT INTO platform.users(name,email,role_id,status) SELECT 'Card admin','cards@example.test',id,'active' FROM platform.roles WHERE key='super_admin' RETURNING id",
  );
  admin = { ...owner, id: r.rows[0].id, pool: "platform", companyId: undefined, permissions: ["co.create", "co.view"] };
});
after(() => h?.close());

test("my card gets a readable address from my name, kept afterwards", async () => {
  h.state.principal = owner;
  card = (await h.get("me/business-card")).body;
  assert.equal(card.slug, "omar-khaled");
  assert.equal(card.path, "/c/omar-khaled");
  assert.equal(card.name, "Omar Khaled");
  assert.deepEqual(card.show, { phone: true, whatsapp: true, email: true });
  assert.equal((await h.get("me/business-card")).body.slug, "omar-khaled");
  // A second person with the same name gets the next free address.
  h.state.principal = other;
  await h.db.query("UPDATE tenant.users SET name='Omar Khaled' WHERE id=$1", [other.id]);
  assert.equal((await h.get("me/business-card")).body.slug, "omar-khaled-2");
});

test("the public page shows only what I chose and counts views", async () => {
  h.state.principal = owner;
  const html = (await page("/c/omar-khaled").expect(200)).text;
  assert.match(html, /Omar Khaled/);
  assert.match(html, /\+201005550142/);
  assert.match(html, /owner@example\.test|test-alpha@example\.test/);
  await h.post("me/business-card", { showPhone: false, showEmail: false }, 200);
  const hidden = (await page("/c/omar-khaled").expect(200)).text;
  assert.ok(!hidden.includes("test-alpha@example.test"));
  assert.ok(hidden.includes("/whatsapp"), "WhatsApp still on");
  assert.ok(!hidden.includes("/call\""));
  await page("/c/omar-khaled/call").expect(404);
  const wa = await page("/c/omar-khaled/whatsapp").expect(302);
  assert.equal(wa.headers.location, "https://wa.me/201005550142");
  const vcf = await page("/c/omar-khaled/contact.vcf").expect(200);
  assert.match(vcf.text, /FN:Omar Khaled/);
  assert.ok(!vcf.text.includes("EMAIL"));
  const me = (await h.get("me/business-card")).body;
  assert.equal(me.month.views, 2);
  assert.equal(me.month.whatsapp, 1);
  assert.equal(me.month.saves, 1);
  await h.post("me/business-card", { showPhone: true, showEmail: true }, 200);
  await page("/c/nobody-here").expect(404);
});

test("Request a call makes a lead for the card's owner, source Business card", async () => {
  h.state.principal = owner;
  const res = await h
    .api()
    .post("/c/omar-khaled/request")
    .set("Origin", "http://" + "127.0.0.1")
    .type("form")
    .send({ name: "Sara Ali", phone: "01012345678", interest: "3BR in New Cairo" });
  // Another site's origin is refused.
  assert.equal(res.status, 403);
  const server = h.app.getHttpServer();
  const req = h.api().post("/c/omar-khaled/request");
  const host = req.url ? new URL(req.url).host : "";
  const ok = await req
    .set("Host", host)
    .set("Origin", "http://" + host)
    .type("form")
    .send({ name: "Sara Ali", phone: "01012345678", interest: "3BR in New Cairo" })
    .expect(303);
  assert.match(ok.headers.location, /\/c\/omar-khaled\?sent=1$/);
  assert.ok(server);
  const lead = (
    await h.db.query("SELECT owner_user_id,source,phone,brokerage_status FROM tenant.leads WHERE company_id=$1 AND phone='+201012345678'", [owner.companyId])
  ).rows[0];
  assert.equal(lead.owner_user_id, owner.id);
  assert.equal(lead.source, "business_card");
  assert.equal(lead.brokerage_status, "new_lead");
  // The same phone again adds a note, not a second lead.
  await h
    .api()
    .post("/c/omar-khaled/request")
    .set("Host", host)
    .set("Origin", "http://" + host)
    .type("form")
    .send({ name: "Sara Ali", phone: "01012345678" })
    .expect(303);
  assert.equal(
    (await h.db.query("SELECT count(*)::int AS n FROM tenant.leads WHERE company_id=$1 AND phone='+201012345678'", [owner.companyId])).rows[0].n,
    1,
  );
  // A bad number shows the form again with the error.
  const bad = await h
    .api()
    .post("/c/omar-khaled/request")
    .set("Host", host)
    .set("Origin", "http://" + host)
    .type("form")
    .send({ name: "Sara", phone: "12" })
    .expect(400);
  assert.match(bad.text, /valid mobile/);
  const me = (await h.get("me/business-card")).body;
  assert.equal(me.month.leads, 1);
  assert.equal(me.month.requests, 2);
});

test("a scanned card can be read in the app", async () => {
  h.state.principal = other;
  const c = (await h.get("business-cards/omar-khaled")).body;
  assert.equal(c.name, "Omar Khaled");
  assert.equal(c.phone, "+201005550142");
  await h.get("business-cards/nope-nope", 404);
});

test("Mujez admins set and remove a company logo; the card shows it", async () => {
  h.state.principal = admin;
  const set = await h
    .api()
    .post(`/admin/api/v1/companies/${owner.companyId}/logo`)
    .set("Origin", h.origin)
    .set("Cookie", cookie)
    .attach("file", png, { filename: "logo.png", contentType: "image/png" })
    .expect(201);
  assert.equal(set.body.hasLogo, true);
  await h
    .api()
    .post(`/admin/api/v1/companies/${owner.companyId}/logo`)
    .set("Origin", h.origin)
    .set("Cookie", cookie)
    .attach("file", Buffer.from("not an image"), { filename: "x.png", contentType: "image/png" })
    .expect(400);
  const logo = await page("/c/omar-khaled/logo").expect(200);
  assert.deepEqual(logo.body, png);
  assert.match((await page("/c/omar-khaled").expect(200)).text, /\/c\/omar-khaled\/logo/);
  h.state.principal = owner;
  assert.ok((await h.get("me/business-card")).body.companyLogoUpdatedAt);
  h.state.principal = admin;
  await h
    .api()
    .post(`/admin/api/v1/companies/${owner.companyId}/logo/remove`)
    .set("Origin", h.origin)
    .set("Cookie", cookie)
    .expect(200);
  await page("/c/omar-khaled/logo").expect(404);
  // Company staff cannot set logos.
  h.state.principal = owner;
  await h
    .api()
    .post(`/admin/api/v1/companies/${owner.companyId}/logo`)
    .set("Origin", h.origin)
    .set("Cookie", cookie)
    .attach("file", png, { filename: "logo.png", contentType: "image/png" })
    .expect(403);
});

test("a disabled employee's card is gone", async () => {
  await h.db.query("UPDATE tenant.users SET status='disabled' WHERE id=$1", [owner.id]);
  await page("/c/omar-khaled").expect(404);
  await h.db.query("UPDATE tenant.users SET status='active' WHERE id=$1", [owner.id]);
});
