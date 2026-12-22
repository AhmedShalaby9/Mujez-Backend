import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { tenantHarness } from "./tenant-harness.mjs";
import { r2Storage } from "../dist/infrastructure/storage/r2.storage.js";

let h, owner, other, property, mediaId, strayId, link;
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const upload = async () => {
  const r = await h.db.query(
    "INSERT INTO tenant.office_media(company_id,created_by,kind,mime,bytes) VALUES($1,$2,'photo','image/png',$3) RETURNING id",
    [owner.companyId, owner.id, png],
  );
  return r.rows[0].id;
};
before(async () => {
  h = await tenantHarness();
  [owner, other] = h.principals;
  await h.db.query(
    "UPDATE platform.companies SET company_type='real_estate_office',status='active' WHERE id=ANY($1)",
    [[owner.companyId, other.companyId]],
  );
  await h.db.query(
    "INSERT INTO tenant.office_cities(company_id,name_en,name_ar) VALUES($1,'Cairo','القاهرة')",
    [owner.companyId],
  );
  h.state.principal = owner;
  mediaId = await upload();
  strayId = await upload();
  const created = await h.post("office/properties", {
    requestId: randomUUID(),
    data: {
      title: "A-12",
      ownerName: "Secret Owner",
      ownerPhones: ["+201000000100"],
      city: "Cairo",
      areaName: "Maadi",
      address: "Hidden Street 9",
      type: "apartment",
      purpose: "sale",
      furnishing: "furnished",
      bedrooms: 2,
      bathrooms: 2,
      area: 120,
      saleMinor: "987654300",
      description: "Bright <flat> & garden",
      photos: ["https://api.example.test/api/v1/office/media/" + mediaId],
    },
  });
  property = created.body.id;
});
after(() => h?.close());

test("uploaded photos can be shown by the sibling dashboard", async () => {
  h.state.principal = owner;
  const r = await request(h.app.getHttpServer())
    .get("/api/v1/office/media/" + mediaId)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64))
    .expect(200);
  assert.equal(r.headers["cross-origin-resource-policy"], "same-site");
});

test("a share link is stable and shows only photos and description", async () => {
  h.state.principal = owner;
  link = (await h.post(`office/properties/${property}/share`, {})).body.path;
  assert.equal(
    (await h.post(`office/properties/${property}/share`, {})).body.path,
    link,
  );
  const page = await request(h.app.getHttpServer()).get(link).expect(200);
  assert.match(page.headers["content-type"], /text\/html/);
  assert.match(page.text, /Bright &lt;flat&gt; &amp; garden/);
  assert.match(page.text, new RegExp(`og:image[^>]+photos/${mediaId}`));
  for (const secret of [
    "Secret Owner",
    "1000000100",
    "Hidden Street",
    "9876543",
    "A-12",
    "Maadi",
  ])
    assert.ok(!page.text.includes(secret), secret);
  const photo = await request(h.app.getHttpServer())
    .get(`${link}/photos/${mediaId}`)
    .expect(200);
  assert.equal(photo.headers["cross-origin-resource-policy"], "cross-origin");
  assert.deepEqual(photo.body, png);
});

test("a shared photo kept in file storage is served from there", async () => {
  await h.db.query(
    "UPDATE tenant.office_media SET bytes=NULL,storage_key='office/k1' WHERE id=$1",
    [mediaId],
  );
  const get = r2Storage.get;
  r2Storage.get = async (key) => (key === "office/k1" ? png : null);
  try {
    const photo = await request(h.app.getHttpServer())
      .get(`${link}/photos/${mediaId}`)
      .expect(200);
    assert.deepEqual(photo.body, png);
  } finally {
    r2Storage.get = get;
    await h.db.query(
      "UPDATE tenant.office_media SET bytes=$2,storage_key=NULL WHERE id=$1",
      [mediaId, png],
    );
  }
});

test("a link reaches nothing else and closes with the property", async () => {
  const server = h.app.getHttpServer();
  await request(server).get(`${link}/photos/${strayId}`).expect(404);
  await request(server)
    .get(link.slice(0, -1) + (link.endsWith("A") ? "B" : "A"))
    .expect(404);
  await request(server)
    .get(link.replace(owner.companyId, other.companyId))
    .expect(404);
  h.state.principal = other;
  await h.post(`office/properties/${property}/share`, {}, 404);
  await h.db.query(
    "UPDATE tenant.office_properties SET status='withdrawn' WHERE id=$1",
    [property],
  );
  await request(server).get(link).expect(404);
  await request(server).get(`${link}/photos/${mediaId}`).expect(404);
});
