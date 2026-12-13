import PDFDocument from "pdfkit";
import { fileURLToPath } from "node:url";
import { amountMajor } from "./reports.service.js";

const font = fileURLToPath(
  new URL("../../../../assets/fonts/NotoSansArabic.ttf", import.meta.url),
);

const PERIOD_LABELS: Record<string, string> = {
  month: "This month",
  quarter: "This quarter",
  ytd: "Year to date",
};

const humanize = (key: string) =>
  key
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

const money = (v: string | null) =>
  v === null ? "n/a" : "EGP " + Number(amountMajor(v)).toLocaleString("en-US");

export interface CompanyReportData {
  asOf: string;
  from: string;
  to: string;
  period: string;
  segment: string;
  funnelKind: string;
  volume: { month: string; deals: number; valueMinor: string }[];
  funnel: { key: string; count: number }[];
  sources: {
    key: string;
    leads: number;
    won: number;
    conversion: number | null;
  }[];
  owners: {
    id: string | null;
    name: string | null;
    leads: number;
    deals: number;
    saleValueMinor: string;
  }[];
  summary: {
    leads: number;
    signedSales: number;
    signedSaleValueMinor: string;
    recordedPaidCommissionMinor: string | null;
  };
  coldCalls: {
    total: number;
    notCalled: number;
    inProgress: number;
    onPipeline: number;
    closed: number;
    callsLogged: number;
    outcomes: { outcome: string; count: number }[];
  } | null;
}

/** The dashboard's "Reports" page (month / quarter / ytd), rendered to an
 * English-only PDF for the owner to download and share. Same data as the
 * CSV export (CompanyReportsService.read). */
export function renderCompanyReportPdf(
  data: CompanyReportData,
  companyName: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 48,
      bufferPages: true,
      info: { Title: "Mujez sales report", Author: "Mujez" },
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    try {
      doc.registerFont("Arabic", font);
      const run = (
        value: string,
        size = 11,
        color = "#111113",
        opts: { bold?: boolean; width?: number } = {},
      ) => {
        const arabic = /[؀-ۿ]/.test(value);
        doc
          .font(arabic ? "Arabic" : opts.bold ? "Helvetica-Bold" : "Helvetica")
          .fontSize(size)
          .fillColor(color)
          .text(value, { width: opts.width ?? 499 });
      };
      const heading = (value: string) => {
        doc.moveDown(0.8);
        run(value, 13, "#111113", { bold: true });
        doc.moveDown(0.3);
      };
      const barRow = (label: string, count: number, max: number, color: string) => {
        const y = doc.y,
          barX = doc.x,
          barWidth = 300,
          barHeight = 14;
        run(label, 10, "#555555", { width: 90 });
        const w = (count / max) * barWidth;
        doc
          .rect(barX + 95, y + 1, Math.max(2, w), barHeight - 2)
          .fill(color);
        doc.fillColor("#111113").fontSize(9).text(String(count), barX + 95 + barWidth + 10, y + 2);
        doc.y = y + 20;
      };

      run("MUJEZ", 22, "#111113", { bold: true });
      run("SALES REPORT", 14, "#555555");
      doc.moveDown(0.4);
      run(companyName, 13, "#111113", { bold: true });
      run(
        `${PERIOD_LABELS[data.period] ?? data.period} · ${data.from} to ${data.to} · Africa/Cairo` +
          (data.segment !== "all"
            ? ` · ${data.segment === "res" ? "Residential" : "Commercial"}`
            : ""),
        10,
        "#555555",
      );
      run(`Generated: ${new Date(data.asOf).toISOString()}`, 9, "#8a8a85");

      heading("Summary");
      const s = data.summary;
      const won = data.sources.reduce((a, x) => a + x.won, 0);
      const kpis: [string, string][] = [
        ["Leads in cohort", String(s.leads)],
        ["Signed sale agreements", String(s.signedSales)],
        ["Signed sale value", money(s.signedSaleValueMinor)],
        [
          "Lead -> won conversion",
          s.leads ? ((won * 100) / s.leads).toFixed(1) + "%" : "n/a",
        ],
        ["Paid commission (recorded)", money(s.recordedPaidCommissionMinor)],
      ];
      for (const [label, value] of kpis)
        run(`${label}: ${value}`, 11, "#111113");

      heading("Signed sale value by month");
      const maxVolume = Math.max(
        1,
        ...data.volume.map((v) => Number(v.valueMinor)),
      );
      for (const v of data.volume) {
        const y = doc.y,
          barX = doc.x,
          barWidth = 300,
          barHeight = 14;
        run(v.month, 10, "#555555", { width: 80 });
        const w = (Number(v.valueMinor) / maxVolume) * barWidth;
        doc
          .rect(barX + 85, y + 1, Math.max(2, w), barHeight - 2)
          .fill("#8BB33A");
        doc
          .fillColor("#111113")
          .fontSize(9)
          .text(`${v.deals} deal(s) · ${money(v.valueMinor)}`, barX + 85 + barWidth + 10, y + 2);
        doc.y = y + 20;
      }

      heading(
        data.funnelKind === "status"
          ? "Pipeline (current lead status)"
          : "Pipeline (current cohort stages)",
      );
      const maxFunnel = Math.max(1, ...data.funnel.map((f) => f.count));
      for (const f of data.funnel.filter((f) => f.count > 0))
        barRow(
          humanize(f.key),
          f.count,
          maxFunnel,
          f.key === "lost" || f.key === "non_potential"
            ? "#E2553B"
            : f.key === "won" || f.key === "closed_deal"
              ? "#2FA35F"
              : "#5B78E5",
        );

      heading("Lead sources");
      for (const src of data.sources.filter((x) => x.leads > 0))
        run(
          `${humanize(src.key)}: ${src.leads} lead(s), ${src.won} won (${src.conversion ?? 0}%)`,
          10,
        );

      if (data.coldCalls) {
        heading("Cold calls");
        const cc = data.coldCalls;
        run(
          `Total contacts: ${cc.total} · Not called: ${cc.notCalled} · In progress: ${cc.inProgress} · On pipeline: ${cc.onPipeline} · Closed: ${cc.closed}`,
          10,
        );
        run(`Calls logged in period: ${cc.callsLogged}`, 10);
        const maxOutcome = Math.max(1, ...cc.outcomes.map((o) => o.count));
        for (const o of cc.outcomes)
          barRow(humanize(o.outcome), o.count, maxOutcome, "#5B78E5");
      }

      heading("Top agents / contract owners");
      const top = [...data.owners].slice(0, 15);
      for (const o of top)
        run(
          `${o.name ?? "Unassigned"} - ${o.deals} deal(s), ${money(o.saleValueMinor)}, ${o.leads} lead(s)`,
          10,
        );
      if (data.owners.length > top.length)
        run(
          `+ ${data.owners.length - top.length} more - see the CSV export for the full list`,
          9,
          "#8a8a85",
        );

      const pages = doc.bufferedPageRange();
      for (let i = 0; i < pages.count; i++) {
        doc.switchToPage(i);
        doc
          .fontSize(8)
          .fillColor("#8a8a85")
          .text(
            `Mujez CRM · page ${i + 1} of ${pages.count}`,
            48,
            doc.page.height - 36,
            { width: 499, align: "center" },
          );
      }
      doc.end();
    } catch (e) {
      doc.destroy();
      reject(e);
    }
  });
}
