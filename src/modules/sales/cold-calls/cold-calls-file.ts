import { BadRequestException } from "@nestjs/common";
import ExcelJS from "exceljs";
import { unzipSync } from "fflate";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { normalizePhone } from "../leads/sales.service.js";
export type ColdFile = { buffer: Buffer; originalname: string; size: number };
export type ColdRow = {
  row: number;
  /** The sheet it came from, when the file has several. */
  sheet?: string;
  name: string;
  phone: string;
  project: string;
};
export type ColdColumnMapping = {
  nameColumn: number;
  phoneColumn: number;
  /** Optional column with the project the contact asked about. */
  projectColumn?: number;
};
export const MAX_ROWS = 6000;
/** Columns a row may use (name, phone, project and whatever else the sheet has). */
const MAX_COLUMNS = 50;
const tooManyRows = () =>
  new BadRequestException(
    `Maximum ${MAX_ROWS.toLocaleString("en-US")} rows per import. Split the file and upload each part.`,
  );
/** A row with at least one value; rows that only carry formatting don't count. */
const filledRow = (inner: string) => /<(?:\w+:)?(?:v|is)\b/.test(inner);
type ColdSheet = { index: number; name: string; sheet: ExcelJS.Worksheet };
/** Rows with data below the header (formatting-only rows at the end don't count). */
function dataRows(sheet: ExcelJS.Worksheet) {
  let last = 1;
  sheet.eachRow((row, n) => {
    if (n > last && row.hasValues) last = n;
  });
  return last;
}
/** Every visible sheet of an XLSX (or the one sheet of a CSV), in order. */
async function readColdBook(file: ColdFile | undefined): Promise<ColdSheet[]> {
  if (!file?.buffer?.length || file.buffer.length > 5 * 1024 * 1024)
    throw new BadRequestException(
      "Upload an XLSX or UTF-8 CSV file up to 5 MB",
    );
  const ext = file.originalname.toLowerCase().split(".").pop();
  if (!["xlsx", "csv"].includes(ext ?? ""))
    throw new BadRequestException(
      "Supported formats: .xlsx and .csv. Save legacy .xls as .xlsx first.",
    );
  const workbook = new ExcelJS.Workbook();
  try {
    if (ext === "xlsx") {
      let bytes = 0,
        entries = 0;
      const files = unzipSync(file.buffer, {
        filter: (f) => {
          bytes += f.originalSize;
          entries++;
          if (bytes > 40 * 1024 * 1024 || entries > 2000)
            throw Error("Workbook too large");
          return true;
        },
      });
      for (const [path, bytes] of Object.entries(files)) {
        if (/^xl\/worksheets\/[^/]+\.xml$/.test(path)) {
          const xml = new TextDecoder().decode(bytes);
          // Only rows with values count: Excel keeps formatting on empty
          // rows far below the data.
          let filled = 0;
          for (const m of xml.matchAll(
            /<(?:\w+:)?row\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?row>/g,
          )) {
            if (!filledRow(m[2] ?? "")) continue;
            filled++;
            const at = /\br=["'](\d+)["']/.exec(m[1] ?? "");
            if (filled > MAX_ROWS + 1 || (at && Number(at[1]) > MAX_ROWS + 1))
              throw tooManyRows();
          }
          if (
            (xml.match(/<(?:\w+:)?c\b/g) ?? []).length >
            (MAX_ROWS + 1) * MAX_COLUMNS
          )
            throw Error("Too many cells");
        }
      }
      await workbook.xlsx.load(file.buffer as any);
      const sheets = workbook.worksheets
        .filter((w) => w.state === "visible")
        .map((sheet, i) => ({ index: i + 1, name: sheet.name, sheet }));
      if (!sheets.length) throw Error("No visible sheet");
      return sheets;
    }
    const raw = new TextDecoder("utf-8", { fatal: true })
      .decode(file.buffer)
      .replace(/^\uFEFF/, "");
    const first = raw.split(/\r?\n/, 1)[0] ?? "";
    const sheet = await workbook.csv.read(Readable.from([raw]), {
      map: (v: string) => v,
      parserOptions: {
        delimiter: first.includes(";") ? ";" : ",",
        maxRows: MAX_ROWS + 2,
      },
    });
    return [{ index: 1, name: file.originalname.replace(/\.csv$/i, ""), sheet }];
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    throw new BadRequestException(
      `Cannot read file. Use a header row, UTF-8 CSV or a valid XLSX (maximum ${MAX_ROWS.toLocaleString("en-US")} rows).`,
    );
  }
}
/**
 * Egyptian mobiles written without +20: 1012345678 (the leading 0 lost) and
 * 201012345678 (the country code without +). Anything else is left as typed.
 */
/**
 * A phone cell as typed or pasted: drop what is not a digit or a leading +
 * (spaces, no-break spaces, direction marks, dots, apostrophes), read Arabic
 * digits, turn a leading 00 into +, then add the country: Egyptian mobiles
 * and landlines get +20 and any other 8–15 digit number gets its missing +.
 */
export function cleanPhone(value: string) {
  const ascii = value.replace(/[٠-٩۰-۹]/g, (c) =>
    String(
      "٠١٢٣٤٥٦٧٨٩".includes(c)
        ? "٠١٢٣٤٥٦٧٨٩".indexOf(c)
        : "۰۱۲۳۴۵۶۷۸۹".indexOf(c),
    ),
  );
  const plus = /^[^0-9+]*\+/.test(ascii);
  let digits = ascii.replace(/[^0-9]/g, "");
  if (!plus && digits.startsWith("00")) return "+" + digits.slice(2);
  if (plus) return "+" + digits;
  const eg = egyptPhone(digits);
  if (eg !== digits) return eg;
  // Egyptian landline written locally (02…, 03…, 040…).
  if (/^0[2-9][0-9]{7,8}$/.test(digits)) return "+20" + digits.slice(1);
  // Any other number without its +: take the digits as country code and number.
  if (/^[1-9][0-9]{7,14}$/.test(digits)) return "+" + digits;
  return digits;
}
/**
 * The text of a phone cell. Excel turns 01012345678 into the number
 * 1012345678, so whole numbers are read as their digits (a number saved as
 * 19294230424.0000001 too). A formula gives its last result, a link its
 * text and rich text its runs; the formula itself is never run or kept.
 */
export function phoneCell(v: unknown): unknown {
  if (typeof v === "number") {
    const r = Math.round(v);
    return Number.isFinite(v) && r > 0 && Number.isSafeInteger(r) && Math.abs(v - r) < 1e-6 ? String(r) : v;
  }
  if (v && typeof v === "object") {
    const o = v as any;
    if ("result" in o) return phoneCell(o.result);
    if (Array.isArray(o.richText)) return o.richText.map((t: any) => t?.text ?? "").join("");
    if (typeof o.text === "string" || typeof o.text === "number") return phoneCell(o.text);
  }
  return v;
}
export function egyptPhone(value: string) {
  const digits = value.replace(/[ ()-]/g, "");
  if (/^1[0125][0-9]{8}$/.test(digits)) return "+20" + digits;
  if (/^201[0125][0-9]{8}$/.test(digits)) return "+" + digits;
  return value;
}
function cellText(v: ExcelJS.CellValue) {
  return v === null || v === undefined ? "" : String(v).trim();
}
/** One sheet's header row and a few sample rows, so the caller can pick which column is which. */
function inspectSheet({ index, name, sheet }: ColdSheet) {
  const last = dataRows(sheet);
  const width = Math.min(sheet.columnCount, MAX_COLUMNS);
  const header = sheet.getRow(1);
  const columns = Array.from({ length: width }, (_, i) => {
    const label = cellText(header.getCell(i + 1).value);
    return { index: i + 1, label: label || null };
  });
  const sample: string[][] = [];
  for (let r = 2; r <= Math.min(last, 4); r++) {
    const row = sheet.getRow(r);
    sample.push(
      Array.from({ length: width }, (_, i) =>
        cellText(row.getCell(i + 1).value),
      ),
    );
  }
  return {
    index,
    name,
    columns,
    sample,
    totalRows: Math.max(last - 1, 0),
    /** A sheet needs a name and a phone column, and rows below the header. */
    usable: width >= 2 && last > 1,
  };
}
/**
 * Every visible sheet with its columns and sample rows. The top-level
 * columns / sample / totalRows describe the first usable sheet, for clients
 * that only know one sheet.
 */
export async function inspectColdFile(file: ColdFile | undefined) {
  const sheets = (await readColdBook(file)).map(inspectSheet);
  const first = sheets.find((s) => s.usable) ?? sheets[0]!;
  if (!sheets.some((s) => s.usable))
    throw new BadRequestException(
      "The file needs at least two columns: one for the name and one for the phone number",
    );
  return {
    sheets,
    columns: first.columns,
    sample: first.sample,
    totalRows: first.totalRows,
    maxRows: MAX_ROWS,
  };
}
/** Which sheets to import and which column is which on each. */
export type ColdSheetMapping = ColdColumnMapping & { sheet: number };
/**
 * Reads the `sheets` form field: a JSON list of {sheet, nameColumn,
 * phoneColumn, projectColumn?}. Without it the single mapping applies to the
 * first usable sheet (older clients).
 */
export function coldMappings(
  b: { sheets?: string } & Partial<ColdColumnMapping>,
): ColdSheetMapping[] | ColdColumnMapping {
  if (b.sheets === undefined) {
    if (b.nameColumn === undefined || b.phoneColumn === undefined)
      throw new BadRequestException(
        "Choose the name and phone columns for at least one sheet",
      );
    return {
      nameColumn: b.nameColumn,
      phoneColumn: b.phoneColumn,
      projectColumn: b.projectColumn,
    };
  }
  let list: unknown;
  try {
    list = JSON.parse(b.sheets);
  } catch {
    list = null;
  }
  const int = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1;
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.length > 50 ||
    !list.every(
      (m) =>
        m &&
        typeof m === "object" &&
        int(m.sheet) &&
        int(m.nameColumn) &&
        int(m.phoneColumn) &&
        (m.projectColumn === undefined || m.projectColumn === null || int(m.projectColumn)),
    ) ||
    new Set(list.map((m: any) => m.sheet)).size !== list.length
  )
    throw new BadRequestException(
      "Choose at least one sheet, each once, with its name and phone columns",
    );
  return list.map((m: any) => ({
    sheet: m.sheet,
    nameColumn: m.nameColumn,
    phoneColumn: m.phoneColumn,
    projectColumn: m.projectColumn ?? undefined,
  }));
}
function checkMapping(sheet: ExcelJS.Worksheet, name: string, mapping: ColdColumnMapping) {
  const width = Math.min(sheet.columnCount, MAX_COLUMNS);
  const where = name ? ` on sheet “${name}”` : "";
  if (
    mapping.nameColumn > width ||
    mapping.phoneColumn > width ||
    mapping.nameColumn === mapping.phoneColumn
  )
    throw new BadRequestException(
      `Choose two different columns for the name and the phone number${where}`,
    );
  const pc = mapping.projectColumn;
  if (
    pc !== undefined &&
    (pc > width || pc === mapping.nameColumn || pc === mapping.phoneColumn)
  )
    throw new BadRequestException(
      `Choose a project column different from the name and phone columns${where}`,
    );
}
/**
 * The contacts of the chosen sheets with the chosen columns. Phones repeated
 * anywhere in the file count once; errors name the sheet and row.
 */
export async function parseColdFile(
  file: ColdFile | undefined,
  mappings: ColdSheetMapping[] | ColdColumnMapping,
) {
  const book = await readColdBook(file);
  const many = Array.isArray(mappings);
  const picked: { s: ColdSheet; m: ColdColumnMapping }[] = many
    ? mappings.map((m) => {
        const s = book.find((x) => x.index === m.sheet);
        if (!s)
          throw new BadRequestException(
            "A chosen sheet is not in this file. Upload it again and choose the sheets.",
          );
        return { s, m };
      })
    : [
        {
          s:
            book.find((x) => x.sheet.columnCount >= 2 && dataRows(x.sheet) > 1) ??
            book[0]!,
          m: mappings,
        },
      ];
  for (const { s, m } of picked) {
    if (Math.min(s.sheet.columnCount, MAX_COLUMNS) < 2)
      throw new BadRequestException(
        "The file needs at least two columns: one for the name and one for the phone number",
      );
    checkMapping(s.sheet, many && book.length > 1 ? s.name : "", m);
  }
  const total = picked.reduce((n, { s }) => n + Math.max(dataRows(s.sheet) - 1, 0), 0);
  if (total > MAX_ROWS) throw tooManyRows();
  const rows: ColdRow[] = [],
    errors: { row: number; sheet?: string; reason: string }[] = [];
  let empty = 0;
  const seen = new Set<string>();
  let duplicate = 0;
  const named = picked.length > 1 || book.length > 1;
  for (const { s, m } of picked) {
    const sheet = s.sheet,
      pc = m.projectColumn,
      last = dataRows(sheet);
    const fail = (row: number, reason: string) =>
      errors.push(named ? { row, sheet: s.name, reason } : { row, reason });
    for (let i = 2; i <= last; i++) {
      const row = sheet.getRow(i),
        n = row.getCell(m.nameColumn).value,
        p = row.getCell(m.phoneColumn).value;
      if ((n === null || n === "") && (p === null || p === "")) {
        empty++;
        continue;
      }
      if (typeof n !== "string" || !n.trim() || n.trim().length > 160) {
        fail(i, "Name must be text between 1 and 160 characters");
        continue;
      }
      const raw = phoneCell(p);
      if (typeof raw !== "string") {
        fail(
          i,
          "Phone must be text. Format the phone column as Text to preserve leading zeros and +.",
        );
        continue;
      }
      try {
        // Letters mean it is not a number (a note or a name in the wrong column).
        if (/\p{L}/u.test(raw)) throw new Error("not a phone");
        const phone = normalizePhone(cleanPhone(raw));
        if (seen.has(phone)) {
          duplicate++;
          continue;
        }
        seen.add(phone);
        const project = pc
          ? cellText(row.getCell(pc).value).replace(/\s+/g, " ").slice(0, 160)
          : "";
        rows.push({ row: i, sheet: named ? s.name : undefined, name: n.trim(), phone, project });
      } catch {
        fail(
          i,
          "Not a phone number. Use the number with its country code (e.g. +971 50…, 966 5…, 01…).",
        );
      }
    }
  }
  return {
    rows,
    errors,
    empty,
    duplicate,
    total,
    hash: createHash("sha256").update(file!.buffer).digest("hex"),
  };
}
export async function coldTemplate() {
  const w = new ExcelJS.Workbook(),
    s = w.addWorksheet("Cold calls");
  s.columns = [
    { header: "name", key: "name", width: 30 },
    { header: "phone", key: "phone", width: 25, style: { numFmt: "@" } },
  ];
  s.getRow(1).font = { bold: true };
  s.views = [{ state: "frozen", ySplit: 1 }];
  return Buffer.from(await w.xlsx.writeBuffer());
}
