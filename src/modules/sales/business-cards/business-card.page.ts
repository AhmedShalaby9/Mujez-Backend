import type { PublicCard } from "./business-card.service.js";

const esc = (v: string) =>
  v.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );

export type PageText = ReturnType<typeof text>;
export const text = (ar: boolean) =>
  ar
    ? {
        dir: "rtl", lang: "ar", call: "اتصال", wa: "واتساب", save: "حفظ جهة الاتصال",
        ask: "تريد أن نتصل بك؟", name: "اسمك", phone: "رقم الموبايل", interest: "مهتم بـ…",
        send: "اطلب مكالمة", thanks: "شكرًا! سنتواصل معك قريبًا.", powered: "مدعوم من موجز",
        gone: "هذا الكارت لم يعد متاحًا.", back: "رجوع للكارت",
      }
    : {
        dir: "ltr", lang: "en", call: "Call", wa: "WhatsApp", save: "Save contact",
        ask: "Want a call back?", name: "Your name", phone: "Mobile number", interest: "Interested in…",
        send: "Request a call", thanks: "Thank you! We’ll call you soon.", powered: "Powered by Mujez",
        gone: "This card is no longer available.", back: "Back to the card",
      };

const css = `*{box-sizing:border-box}body{margin:0;background:#F4F4F0;color:#111113;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif}
main{max-width:440px;margin:0 auto;padding:20px 16px 32px}
.card{background:#111113;color:#fff;border-radius:24px;padding:22px;text-align:center}
.co{display:flex;align-items:center;justify-content:center;gap:8px;font-size:13px;color:#C8F169;font-weight:600;margin-bottom:18px}
.co img{height:28px;max-width:120px;object-fit:contain;border-radius:6px;background:#fff;padding:2px}
.av{width:96px;height:96px;border-radius:50%;margin:0 auto 12px;object-fit:cover;display:block;border:3px solid #C8F169}
.in{width:96px;height:96px;border-radius:50%;margin:0 auto 12px;background:#C8F169;color:#111113;font-size:34px;font-weight:700;display:flex;align-items:center;justify-content:center}
h1{font-size:22px;margin:0}.t{color:#A1A1A6;font-size:14px;margin-top:2px}
.ln{margin-top:14px;font-size:14px;color:#E4E4E7;direction:ltr;overflow-wrap:anywhere}
.acts{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:14px 0}
.acts a{display:block;text-align:center;padding:12px 6px;border-radius:14px;background:#fff;border:1px solid #E7E7E2;color:#111113;text-decoration:none;font-weight:600;font-size:14px}
.acts a.wa{background:#25D366;border-color:#25D366;color:#fff}
form{background:#fff;border:1px solid #E7E7E2;border-radius:20px;padding:16px}
h2{font-size:17px;margin:0 0 10px}
input{width:100%;font:inherit;padding:12px;border-radius:12px;border:1px solid #E7E7E2;background:#F7F7F4;margin-bottom:8px}
button{width:100%;font:inherit;font-weight:700;padding:13px;border:0;border-radius:14px;background:#111113;color:#C8F169}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.ok{background:#EEF6DA;color:#2F4A0A;border-radius:16px;padding:14px;margin-bottom:12px;text-align:center;font-weight:600}
.err{background:#FBE9E4;color:#B4442F;border-radius:12px;padding:10px;margin-bottom:8px;font-size:14px}
.pw{text-align:center;color:#8A8A90;font-size:12px;margin-top:18px}`;

const shell = (t: PageText, title: string, head: string, body: string) =>
  `<!doctype html><html lang="${t.lang}" dir="${t.dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title>${head}<style>${css}</style></head><body><main>${body}</main></body></html>`;

const initials = (name: string) =>
  name.trim().split(/\s+/).slice(0, 2).map((w) => [...w][0] ?? "").join("").toUpperCase();

/** The client's view of a card: who, Call / WhatsApp / Save contact, and a
 * Request a call form. Links go through the API so the card can count them. */
export function cardPage(
  card: PublicCard,
  base: string,
  ar: boolean,
  state: { sent?: boolean; error?: string } = {},
) {
  const t = text(ar);
  const company = ar ? card.company.ar : card.company.en;
  const title = ar ? card.title.ar : card.title.en;
  const at = esc(`${base}/c/${card.slug}`);
  const meta = (k: string, v: string) => `<meta property="${k}" content="${esc(v)}">`;
  const acts = [
    card.phone ? `<a href="${at}/call">${t.call}</a>` : "",
    card.whatsapp ? `<a class="wa" href="${at}/whatsapp">${t.wa}</a>` : "",
    `<a href="${at}/contact.vcf">${t.save}</a>`,
  ].filter(Boolean);
  return shell(
    t,
    `${card.name} · ${company}`,
    meta("og:title", `${card.name} · ${company}`) +
      meta("og:description", title) +
      meta("og:type", "profile") +
      (card.hasPhoto ? meta("og:image", `${at}/photo`) : ""),
    `<section class="card">
      <div class="co">${card.hasLogo ? `<img src="${at}/logo" alt="">` : ""}<span>${esc(company)}</span></div>
      ${card.hasPhoto ? `<img class="av" src="${at}/photo" alt="">` : `<div class="in">${esc(initials(card.name))}</div>`}
      <h1 dir="auto">${esc(card.name)}</h1><div class="t" dir="auto">${esc(title)}</div>
      ${card.phone ? `<div class="ln">${esc(card.phone)}</div>` : ""}${card.email ? `<div class="ln">${esc(card.email)}</div>` : ""}
    </section>
    <nav class="acts" style="grid-template-columns:repeat(${acts.length},1fr)">${acts.join("")}</nav>
    ${state.sent ? `<div class="ok">${t.thanks}</div>` : `<form method="post" action="${at}/request">
      <h2>${t.ask}</h2>${state.error ? `<div class="err">${esc(state.error)}</div>` : ""}
      <input name="name" required minlength="2" maxlength="120" placeholder="${t.name}" autocomplete="name">
      <input name="phone" required maxlength="25" inputmode="tel" dir="ltr" placeholder="${t.phone}" autocomplete="tel">
      <input name="interest" maxlength="500" placeholder="${t.interest}">
      <div class="hp" aria-hidden="true"><input name="website" tabindex="-1" autocomplete="off"></div>
      <button type="submit">${t.send}</button></form>`}
    <div class="pw">${t.powered}</div>`,
  );
}

export const goneCardPage = (ar: boolean) => {
  const t = text(ar);
  return shell(t, "Mujez", "", `<div class="ok">${t.gone}</div>`);
};

/** A contact file for phones' "Add to contacts". */
export function vcard(card: PublicCard, base: string) {
  const v = (s: string) => s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/([,;])/g, "\\$1");
  const parts = card.name.trim().split(/\s+/);
  const last = parts.length > 1 ? parts.pop()! : "";
  return [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `N:${v(last)};${v(parts.join(" "))};;;`,
    `FN:${v(card.name)}`,
    `ORG:${v(card.company.en || card.company.ar)}`,
    `TITLE:${v(card.title.en)}`,
    card.phone ? `TEL;TYPE=CELL:${card.phone}` : "",
    card.email ? `EMAIL;TYPE=WORK:${card.email}` : "",
    `URL:${base}/c/${card.slug}`,
    "END:VCARD",
    "",
  ]
    .filter((l) => l !== "")
    .join("\r\n") + "\r\n";
}
