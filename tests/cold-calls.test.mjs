import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { tenantHarness } from "./tenant-harness.mjs";
import {
  parseColdFile,
  coldTemplate,
} from "../dist/modules/sales/cold-calls/cold-calls-file.js";
let h, p, other, rows;
const data =
  "name,phone\nAhmed,01012345678\nAhmed repeated,+201012345678\nReem,+201112345678\nBad,no-number\n,01212345678\n";
const b = (x) => ({ requestId: randomUUID(), ...x });
const upload = (
  path,
  raw = data,
  fields = {},
  status = 201,
  name = "contacts.csv",
) => {
  let r = h
    .api()
    .post("/api/v1/cold-calls/" + path)
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64));
  const merged =
    path === "columns" ? fields : { nameColumn: 1, phoneColumn: 2, ...fields };
  for (const [k, v] of Object.entries(merged)) r = r.field(k, v);
  return r
    .attach("file", Buffer.from(raw), {
      filename: name,
      contentType: name.endsWith("xlsx")
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : "text/csv",
    })
    .expect(status);
};
before(async () => {
  h = await tenantHarness();
  [p, other] = h.principals;
  p.company = { type: "brokerage" };
  other.company = { type: "brokerage" };
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = p;
  h.state.failAudit = false;
});
const mapping = { nameColumn: 1, phoneColumn: 2 };
test("Egyptian numbers import without +20: 01…, 1…, 201… and local landlines", async () => {
  const r = await parseColdFile(
    {
      buffer: Buffer.from(
        "name,phone\nZero,01012345678\nNoZero,1112345678\nCountry,201212345678\nSpaced,20 155 123 4567\nForeign,+971501234567\nShort,12345\nLandline,0223456789\n",
      ),
      originalname: "eg.csv",
    },
    mapping,
  );
  assert.deepEqual(
    r.rows.map((x) => x.phone),
    ["+201012345678", "+201112345678", "+201212345678", "+201551234567", "+971501234567", "+20223456789"],
  );
  assert.deepEqual(
    r.errors.map((e) => e.row),
    [7],
  );
});

test("phones pasted with hidden characters or without + are accepted", async () => {
  const r = await parseColdFile(
    {
      buffer: Buffer.from(
        "name,phone\nNbsp,01223480146\u00A0\nMarks,\u200E01020520617\u200F\nQuote,'01152289667\nDots,0102.255.3600\nUAE,971557171077\nKSA,966552680386\nZeros,00971501234567\nTab,\t01094713006\nWord,call me\nLebanon,96170297126\nShortIntl,96512345678\nLocal8,44771069\nTooShort,1234567\nMansoura,0501234567\n",
      ),
      originalname: "pasted.csv",
    },
    mapping,
  );
  assert.deepEqual(
    r.rows.map((x) => x.phone),
    ["+201223480146", "+201020520617", "+201152289667", "+201022553600", "+971557171077", "+966552680386", "+971501234567", "+201094713006", "+96170297126", "+96512345678", "+44771069", "+20501234567"],
  );
  // Letters and fewer than 8 digits are rejected; 0… landlines read as Egyptian.
  assert.deepEqual(r.errors.map((e) => e.row), [10, 14]);
});

test("XLSX phone cells saved as numbers, formulas, links or rich text are read as their digits", async () => {
  const w = new ExcelJS.Workbook();
  const s = w.addWorksheet("Contacts");
  s.addRow(["name", "phone"]);
  s.addRow(["US", 19294230424]);
  s.addRow(["KSA", 966540365857]);
  s.addRow(["Float", 19294230424.0000001]);
  s.addRow(["Formula", { formula: "B2*1", result: 393461849039 }]);
  s.addRow(["Link", { text: "01274499161", hyperlink: "tel:01274499161" }]);
  s.addRow(["Rich", { richText: [{ text: "0122" }, { text: "2103310" }] }]);
  s.addRow(["Canada", "1(416)209-3944"]);
  s.addRow(["Fraction", 12.5]);
  const x = await parseColdFile({ buffer: Buffer.from(await w.xlsx.writeBuffer()), originalname: "c.xlsx" }, mapping);
  assert.deepEqual(
    x.rows.map((r) => r.phone),
    ["+19294230424", "+966540365857", "+393461849039", "+201274499161", "+201222103310", "+14162093944"],
  );
  assert.equal(x.duplicate, 1);
  assert.deepEqual(x.errors.map((e) => e.row), [9]);
});

test("CSV and XLSX honor the chosen column mapping in any order, preserve phone text, read formula results and whole numbers, reject oversized/too-narrow sheets", async () => {
  const parsed = await parseColdFile(
    { buffer: Buffer.from("\uFEFF" + data), originalname: "data.csv" },
    mapping,
  );
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.duplicate, 1);
  assert.equal(parsed.errors.length, 2);
  assert.equal(parsed.rows[0].phone, "+201012345678");
  const w = new ExcelJS.Workbook();
  const s = w.addWorksheet("Contacts");
  s.addRow(["name", "phone"]);
  s.addRow(["Arabic", "٠١٢١٢٣٤٥٦٧٨"]);
  s.addRow(["Number", 1012345678]);
  s.addRow(["Formula", { formula: "1+1", result: "01000000000" }]);
  const x = await parseColdFile(
    {
      buffer: Buffer.from(await w.xlsx.writeBuffer()),
      originalname: "contacts.xlsx",
    },
    mapping,
  );
  // The number cell lost its leading 0; it is read back as an Egyptian mobile.
  // A formula is never run: its saved result is read like a typed value.
  assert.equal(x.rows.length, 3);
  assert.equal(x.errors.length, 0);
  assert.equal(x.rows[1].phone, "+201012345678");
  assert.equal(x.rows[2].phone, "+201000000000");
  const swapped = await parseColdFile(
    {
      buffer: Buffer.from("phone,name\n01012345678,Someone"),
      originalname: "swapped.csv",
    },
    { nameColumn: 2, phoneColumn: 1 },
  );
  assert.equal(swapped.rows[0].name, "Someone");
  assert.equal(swapped.rows[0].phone, "+201012345678");
  await assert.rejects(
    parseColdFile(
      { buffer: Buffer.from("name\nOnlyOneColumn"), originalname: "one.csv" },
      mapping,
    ),
    (e) => e.getStatus() === 400,
  );
  await assert.rejects(
    parseColdFile(
      { buffer: Buffer.from(data), originalname: "data.csv" },
      { nameColumn: 1, phoneColumn: 1 },
    ),
    (e) => e.getStatus() === 400,
  );
  await assert.rejects(
    parseColdFile(
      {
        buffer: Buffer.from(
          "name,phone\n" + "Someone,01012345678\n".repeat(6001),
        ),
        originalname: "large.csv",
      },
      mapping,
    ),
    (e) => e.getStatus() === 400,
  );
  await assert.rejects(
    parseColdFile(
      { buffer: Buffer.from("binary"), originalname: "old.xls" },
      mapping,
    ),
    (e) => e.getStatus() === 400,
  );
  const t = new ExcelJS.Workbook();
  await t.xlsx.load(await coldTemplate());
  assert.equal(t.worksheets[0].getColumn(2).numFmt, "@");
});
test("the columns endpoint reports headers and sample rows so the caller can map any layout, including extra columns", async () => {
  const raw =
    "full name,city,mobile\nSara,Cairo,01055555555\nKhaled,Giza,01066666666\n";
  const cols = (await upload("columns", raw, {})).body;
  assert.deepEqual(cols.columns, [
    { index: 1, label: "full name" },
    { index: 2, label: "city" },
    { index: 3, label: "mobile" },
  ]);
  assert.deepEqual(cols.sample, [
    ["Sara", "Cairo", "01055555555"],
    ["Khaled", "Giza", "01066666666"],
  ]);
  assert.equal(cols.totalRows, 2);
  const preview = (
    await upload("preview", raw, { nameColumn: 1, phoneColumn: 3 })
  ).body;
  assert.equal(preview.valid, 2);
  assert.equal(preview.sample[0].name, "Sara");
  assert.equal(preview.sample[0].phone, "+201055555555");
});
test("preview has no CRM writes; importing is scoped, deduplicated and idempotent without adding pipeline leads", async () => {
  const preview = (await upload("preview")).body;
  assert.equal(preview.valid, 2);
  assert.equal(preview.rejected, 2);
  assert.equal(preview.duplicates, 1);
  assert.equal((await h.get("cold-calls")).body.total, 0);
  const req = b({});
  const first = (await upload("import", data, req)).body;
  assert.equal(first.imported, 2);
  assert.deepEqual((await upload("import", data, req)).body, first);
  assert.equal((await upload("import", data, b({}))).body.imported, 0);
  assert.equal((await h.get("leads")).body.total, 0);
  assert.equal((await h.get("pipeline")).body.total, 0);
  rows = (await h.get("cold-calls")).body.items;
  assert.equal(rows.length, 2);
  h.state.principal = other;
  assert.equal((await h.get("cold-calls")).body.total, 0);
  await h.post(
    "cold-calls/" + rows[0].id + "/pipeline-status",
    b({ version: 0, status: "potential" }),
    404,
  );
  const isolated = await h.database.tenant(
    other.companyId,
    async (c) =>
      (await c.query("SELECT count(*)::int n FROM tenant.cold_calls")).rows[0]
        .n,
  );
  assert.equal(isolated, 0);
});
test("pipeline-status places a cold call on the board as a brokerage stage, without ever creating a lead", async () => {
  const req = b({ version: 0, status: "potential" });
  const result = (
    await h.post("cold-calls/" + rows[0].id + "/pipeline-status", req)
  ).body;
  assert.equal(result.pipelineStatus, "potential");
  assert.deepEqual(
    (await h.post("cold-calls/" + rows[0].id + "/pipeline-status", req)).body,
    result,
  );
  assert.equal((await h.get("leads")).body.total, 0);
  const board = (await h.get("pipeline")).body;
  assert.equal(board.total, 1);
  const card = board.items.find((x) => x.kind === "cold_call");
  assert.ok(card);
  assert.equal(card.coldCallId, rows[0].id);
  assert.equal(card.leadId, null);
  assert.equal(card.brokerageStatus, "potential");
  assert.equal(card.owner.id, p.id);
  assert.equal(board.stats.find((s) => s.stage === "potential").count, 1);
  // Dragging the card to another column calls the same action again.
  const moved = (
    await h.post(
      "cold-calls/" + rows[0].id + "/pipeline-status",
      b({ ...req, requestId: randomUUID(), version: 1, status: "hot_case" }),
    )
  ).body;
  assert.equal(moved.pipelineStatus, "hot_case");
  // The board shows each card's latest comment.
  await h.db.query(
    "INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,notes) VALUES($1,$2,$3,'note','Wants a 3BR in Zayed')",
    [p.companyId, rows[0].id, p.id],
  );
  assert.equal(
    (await h.get("pipeline")).body.items.find((x) => x.kind === "cold_call")
      .lastComment,
    "Wants a 3BR in Zayed",
  );
  await h.post(
    "cold-calls/" + rows[0].id + "/pipeline-status",
    b({ ...req, requestId: randomUUID(), version: 2, status: "hot_case" }),
    409,
  );
  await h.post(
    "cold-calls/" + rows[0].id + "/pipeline-status",
    b({ ...req, requestId: randomUUID(), version: 1, status: "eoi" }),
    409,
  );
  assert.equal((await h.get("leads")).body.total, 0);
  // The "On pipeline" filter lists exactly the marked contacts.
  const onBoard = (await h.get("cold-calls?status=pipeline")).body;
  assert.deepEqual(
    onBoard.items.map((x) => [x.id, x.pipelineStatus]),
    [[rows[0].id, "hot_case"]],
  );
  // Reports show where cold calls stand and how many reached the pipeline.
  const cold = (await h.get("reports")).body.coldCalls;
  assert.equal(cold.onPipeline, 1);
  assert.deepEqual(cold.pipeline, [{ status: "hot_case", count: 1 }]);
  assert.equal(cold.movedToPipeline, 1);
  assert.equal(
    cold.total,
    cold.notCalled + cold.inProgress + cold.onPipeline + cold.closed,
  );
});
test("audit failure rolls back imports and pipeline-status moves; duplicate CRM contacts are skipped", async () => {
  h.state.failAudit = true;
  await upload("import", "name,phone\nRollback,01212345679", b({}), 500);
  assert.equal((await h.get("cold-calls?status=all")).body.total, 2);
  await h.post(
    "cold-calls/" + rows[1].id + "/pipeline-status",
    b({ version: 0, status: "potential" }),
    500,
  );
  const afterRollback = (await h.get("cold-calls?status=all")).body.items.find(
    (x) => x.id === rows[1].id,
  );
  assert.equal(afterRollback.pipelineStatus, null);
  assert.equal((await h.get("leads")).body.total, 0);
  h.state.failAudit = false;
  const preview = (
    await upload("preview", "name,phone\nExisting," + rows[0].phone)
  ).body;
  assert.equal(preview.valid, 0);
  assert.equal(preview.duplicates, 1);
});
test("own-scope users cannot read or move another agent's records on the pipeline, or assign their import to someone else", async () => {
  p.permissions.push("team.read", "team.manage");
  const invite = (
    await h.post("team/invite", {
      name: "Cold Sales",
      email: "cold@example.test",
      role: "agent",
    })
  ).body;
  await h.post(
    "team/activate",
    { token: invite.token, password: "cold-sales-fixture-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [invite.accountId],
    )
  ).rows[0];
  const { SessionService } =
    await import("../dist/common/auth/session.service.js");
  const principal = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
  principal.company = { type: "brokerage" };
  const id = principal.id;
  h.state.principal = principal;
  assert.equal((await h.get("cold-calls?status=all")).body.total, 0);
  await h.post(
    "cold-calls/" + rows[1].id + "/pipeline-status",
    b({ version: 0, status: "potential" }),
    404,
  );
  // A salesperson works their contacts but cannot upload lists.
  assert.equal((await h.get("cold-calls/options")).body.canImport, false);
  await upload("columns", data, {}, 403);
  await upload("preview", data, {}, 403);
  await upload("import", "name,phone\nOwn,01212345670", b({}), 403);
  await h.get("cold-calls/template", 403);
  for (const role of ["team_lead", "sales_manager", "head_of_sales"]) {
    h.state.principal = { ...principal, role, roles: [role], scope: "company" };
    await upload("preview", data, {}, 403);
  }
  // A Sales Admin can, including as an additional role.
  h.state.principal = {
    ...principal,
    roles: ["agent", "sales_admin"],
    scope: "company",
  };
  assert.equal((await h.get("cold-calls/options")).body.canImport, true);
  await h.get("cold-calls/template");
  const own = (
    await upload("import", "name,phone\nOwn,01212345670", {
      ...b({}),
      ownerId: id,
    })
  ).body;
  assert.equal(own.imported, 1);
  h.state.principal = principal;
  assert.equal((await h.get("cold-calls")).body.items[0].ownerId, id);
  h.state.principal = p;
  assert.equal((await h.get("cold-calls/options")).body.canImport, true);
  h.state.principal = { ...p, permissions: ["leads.read"] };
  await upload("preview", data, {}, 403);
});

test("the source typed at upload is saved on each contact, listed and filterable", async () => {
  const list = async (query = "") =>
    (await h.get("cold-calls?status=all&limit=100" + query)).body.items;
  await upload(
    "import",
    "name,phone\nSource One,01099990001\nSource Two,01099990002\n",
    { requestId: randomUUID(), source: "  معرض العقارات 2026  " },
  );
  await upload("import", "name,phone\nNo Source,01099990003\n", {
    requestId: randomUUID(),
  });
  await upload(
    "import",
    "name,phone\nToo Long,01099990004\n",
    { requestId: randomUUID(), source: "x".repeat(121) },
    400,
  );
  const found = await list(
    "&source=" + encodeURIComponent("معرض العقارات 2026"),
  );
  assert.deepEqual(found.map((r) => r.name).sort(), [
    "Source One",
    "Source Two",
  ]);
  assert.equal(found[0].source, "معرض العقارات 2026");
  assert.equal((await list()).find((r) => r.name === "No Source").source, "");
  assert.deepEqual((await h.get("cold-calls/options")).body.sources, [
    "معرض العقارات 2026",
  ]);
  assert.equal(
    (await h.get(`cold-calls/${found[0].id}/history`)).body.item.source,
    "معرض العقارات 2026",
  );
  // Another company never sees these sources.
  h.state.principal = other;
  assert.deepEqual((await h.get("cold-calls/options")).body.sources, []);
});
test("an optional project column is saved on each contact, listed, searchable and shown in history", async () => {
  const list = async (query = "") =>
    (await h.get("cold-calls?status=all&limit=100" + query)).body.items;
  const raw =
    "name,phone,project\nProject One,01099991001,  Mountain   View \nProject None,01099991002,\n";
  const preview = (await upload("preview", raw, { projectColumn: 3 })).body;
  assert.equal(preview.sample[0].project, "Mountain View");
  await upload("import", raw, { requestId: randomUUID(), projectColumn: 3 });
  await upload("import", "name,phone\nNo Project Column,01099991003\n", {
    requestId: randomUUID(),
  });
  for (const bad of [1, 2, 9])
    await upload(
      "import",
      raw,
      { requestId: randomUUID(), projectColumn: bad },
      400,
    );
  const all = await list();
  const one = all.find((r) => r.name === "Project One");
  assert.equal(one.project, "Mountain View");
  assert.equal(all.find((r) => r.name === "Project None").project, "");
  assert.equal(all.find((r) => r.name === "No Project Column").project, "");
  assert.deepEqual(
    (await list("&q=" + encodeURIComponent("mountain"))).map((r) => r.name),
    ["Project One"],
  );
  assert.equal(
    (await h.get(`cold-calls/${one.id}/history`)).body.item.project,
    "Mountain View",
  );
});
test("a company can require a comment to mark a cold call as Potential; it is saved as the latest comment", async () => {
  await upload(
    "import",
    "name,phone\nNeeds reason,+201277770001\nNo reason needed,+201277770002\n",
    { requestId: randomUUID(), source: "Potential rule" },
  );
  const [first, second] = (
    await h.get("cold-calls?status=all&source=Potential%20rule")
  ).body.items.sort((a, z) => a.name.localeCompare(z.name));
  let options = (await h.get("cold-calls/options")).body;
  assert.deepEqual(options.settings, {
    potentialCommentRequired: false,
    pullEnabled: false,
    pullBatchSize: 40,
    version: 0,
  });
  assert.equal(options.canConfigure, true);
  // Only the admin or a Sales Admin changes it.
  h.state.principal = {
    ...p,
    pool: "company_user",
    role: "agent",
    roles: ["agent"],
  };
  await h.post(
    "cold-calls/settings",
    b({ potentialCommentRequired: true, version: 0 }),
    403,
  );
  h.state.principal = p;
  const on = (
    await h.post(
      "cold-calls/settings",
      b({ potentialCommentRequired: true, version: 0 }),
    )
  ).body;
  assert.deepEqual(on, {
    potentialCommentRequired: true,
    pullEnabled: false,
    pullBatchSize: 40,
    version: 1,
  });
  await h.post(
    "cold-calls/settings",
    b({ potentialCommentRequired: false, version: 0 }),
    409,
  );
  const mark = (row, more = {}, status) =>
    h.post(
      `cold-calls/${row.id}/pipeline-status`,
      b({ version: row.version, status: "potential", ...more }),
      status,
    );
  const missing = (await mark(second, {}, 400)).body;
  assert.equal(missing.code, "potential_comment_required");
  await mark(second, { comment: " ok " }, 400);
  await mark(second, { comment: "Wants a villa in Zayed, budget 12M" });
  const listed = (await h.get("cold-calls?status=pipeline")).body.items.find(
    (x) => x.id === second.id,
  );
  assert.equal(listed.lastComment, "Wants a villa in Zayed, budget 12M");
  // Moving along the pipeline afterwards doesn't need one.
  await h.post(
    `cold-calls/${second.id}/pipeline-status`,
    b({ version: listed.version, status: "hot_case" }),
  );
  // Turned off: no comment needed.
  await h.post(
    "cold-calls/settings",
    b({ potentialCommentRequired: false, version: 1 }),
  );
  await mark(first);
  options = (await h.get("cold-calls/options")).body;
  assert.deepEqual(options.settings, {
    potentialCommentRequired: false,
    pullEnabled: false,
    pullBatchSize: 40,
    version: 2,
  });
});

const workbook = async (build) => {
  const w = new ExcelJS.Workbook();
  build(w);
  return Buffer.from(await w.xlsx.writeBuffer());
};
const phone = (n) => "010" + String(70000000 + n).padStart(8, "0");

test("a workbook with several sheets: every visible sheet is listed and the chosen ones import, each with its own columns", async () => {
  const xlsx = await workbook((w) => {
    const a = w.addWorksheet("October");
    a.addRow(["name", "phone", "project"]);
    a.addRow(["Mona", phone(1), "Mivida"]);
    a.addRow(["Tarek", phone(2), "Sodic East"]);
    // A different layout on the second sheet: phone first, no project.
    const b2 = w.addWorksheet("November");
    b2.addRow(["mobile", "client"]);
    b2.addRow([phone(3), "Nour"]);
    b2.addRow([phone(1), "Mona again"]); // same phone as October: once
    b2.addRow(["no-number", "Bad row"]);
    const skip = w.addWorksheet("Notes");
    skip.addRow(["just one column"]);
    skip.addRow(["text"]);
    const hidden = w.addWorksheet("Old");
    hidden.state = "hidden";
    hidden.addRow(["name", "phone"]);
    hidden.addRow(["Hidden", phone(9)]);
  });
  const cols = (await upload("columns", xlsx, {}, 201, "months.xlsx")).body;
  assert.deepEqual(
    cols.sheets.map((s) => [s.index, s.name, s.totalRows, s.usable]),
    [
      [1, "October", 2, true],
      [2, "November", 3, true],
      [3, "Notes", 1, false],
    ],
  );
  assert.deepEqual(cols.sheets[1].columns, [
    { index: 1, label: "mobile" },
    { index: 2, label: "client" },
  ]);
  assert.equal(cols.maxRows, 6000);
  // Older clients still get the first sheet at the top level.
  assert.equal(cols.columns[0].label, "name");

  const sheets = JSON.stringify([
    { sheet: 1, nameColumn: 1, phoneColumn: 2, projectColumn: 3 },
    { sheet: 2, nameColumn: 2, phoneColumn: 1 },
  ]);
  const preview = (
    await upload("preview", xlsx, { sheets }, 201, "months.xlsx")
  ).body;
  assert.equal(preview.total, 5);
  assert.equal(preview.valid, 3);
  assert.equal(preview.duplicates, 1);
  assert.deepEqual(preview.errors, [
    {
      row: 4,
      sheet: "November",
      reason:
        "Not a phone number. Use the number with its country code (e.g. +971 50…, 966 5…, 01…).",
    },
  ]);
  assert.deepEqual(
    preview.sample.map((r) => [r.sheet, r.name, r.project]),
    [
      ["October", "Mona", "Mivida"],
      ["October", "Tarek", "Sodic East"],
      ["November", "Nour", ""],
    ],
  );
  const done = (
    await upload("import", xlsx, b({ sheets, source: "Months" }), 201, "months.xlsx")
  ).body;
  assert.equal(done.imported, 3);
  const listed = (await h.get("cold-calls?source=Months&limit=10")).body.items;
  assert.deepEqual(listed.map((r) => r.name).sort(), ["Mona", "Nour", "Tarek"]);

  // Only one sheet chosen.
  const one = (
    await upload(
      "preview",
      xlsx,
      { sheets: JSON.stringify([{ sheet: 2, nameColumn: 2, phoneColumn: 1 }]) },
      201,
      "months.xlsx",
    )
  ).body;
  assert.equal(one.total, 3);
  // Bad choices are refused with a clear reason.
  for (const bad of [
    "[]",
    "not json",
    JSON.stringify([{ sheet: 3, nameColumn: 1, phoneColumn: 2 }]),
    JSON.stringify([{ sheet: 7, nameColumn: 1, phoneColumn: 2 }]),
    JSON.stringify([{ sheet: 1, nameColumn: 2, phoneColumn: 2 }]),
    JSON.stringify([
      { sheet: 1, nameColumn: 1, phoneColumn: 2 },
      { sheet: 1, nameColumn: 1, phoneColumn: 2 },
    ]),
  ])
    await upload("preview", xlsx, { sheets: bad }, 400, "months.xlsx");
});

test("up to 6,000 rows import across the chosen sheets; more is refused", async () => {
  const rowsOf = (from, n) =>
    Array.from({ length: n }, (_, i) => ["Big " + (from + i), phone(1000 + from + i)]);
  const xlsx = await workbook((w) => {
    for (const [name, from] of [["A", 0], ["B", 3000]]) {
      const s = w.addWorksheet(name);
      s.addRow(["name", "phone"]);
      for (const r of rowsOf(from, 3000)) s.addRow(r);
    }
  });
  const both = JSON.stringify([
    { sheet: 1, nameColumn: 1, phoneColumn: 2 },
    { sheet: 2, nameColumn: 1, phoneColumn: 2 },
  ]);
  const started = Date.now();
  const done = (
    await upload("import", xlsx, b({ sheets: both, source: "Big", unassigned: "true" }), 201, "big.xlsx")
  ).body;
  assert.equal(done.total, 6000);
  assert.equal(done.imported, 6000);
  assert.ok(Date.now() - started < 30000, "imports 6,000 rows in reasonable time");
  assert.equal((await h.get("cold-calls?source=Big&view=all&status=all&limit=1")).body.total, 6000);

  const tooMany = await workbook((w) => {
    for (const [name, from] of [["A", 0], ["B", 3000]]) {
      const s = w.addWorksheet(name);
      s.addRow(["name", "phone"]);
      for (const r of rowsOf(from + 20000, name === "B" ? 3001 : 3000)) s.addRow(r);
    }
  });
  const r = await upload("preview", tooMany, { sheets: both }, 400, "too-many.xlsx");
  assert.match(r.body.message, /Maximum 6,000 rows/);
  // One sheet of the same file is fine.
  await upload(
    "preview",
    tooMany,
    { sheets: JSON.stringify([{ sheet: 1, nameColumn: 1, phoneColumn: 2 }]) },
    201,
    "too-many.xlsx",
  );
});
