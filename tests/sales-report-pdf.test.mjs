import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
let h, p;
const req = (b) => ({ requestId: randomUUID(), ...b });
before(async () => {
  h = await tenantHarness();
  [p] = h.principals;
});
after(() => h?.close());
test("sales report PDF export requires reports.export", async () => {
  const old = p.permissions;
  h.state.principal = {
    ...p,
    permissions: old.filter((x) => x !== "reports.export"),
  };
  await h.post("reports/export-pdf", req({ period: "month" }), 403);
  h.state.principal = p;
});
test("sales report PDF export returns a valid PDF with a .pdf filename", async () => {
  const d = (await h.post("reports/export-pdf", req({ period: "month" })))
    .body;
  assert.match(d.fileName, /^mujez-report-.*\.pdf$/);
  const bytes = Buffer.from(d.content, "base64");
  assert.ok(bytes.subarray(0, 5).toString("latin1").startsWith("%PDF-"));
  assert.ok(bytes.length > 500);
});
test("a retried PDF export with the same requestId replays the same content", async () => {
  const b = req({ period: "month" });
  const first = (await h.post("reports/export-pdf", b)).body;
  const second = (await h.post("reports/export-pdf", b)).body;
  assert.equal(second.content, first.content);
});
test("PDF export is audited as report.exported with format pdf", async () => {
  const rows = (
    await h.db.query(
      "SELECT after FROM tenant.audit_logs WHERE company_id=$1 AND action='report.exported' AND after->>'format'='pdf'",
      [p.companyId],
    )
  ).rows;
  assert.ok(rows.length >= 1);
});
