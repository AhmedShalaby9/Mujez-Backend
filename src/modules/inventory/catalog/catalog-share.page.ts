/** The public catalog page sent to clients. It only ever receives the public
 * view built by CatalogService.shared (no seller, references or preferences). */

export type Bi = { en?: string; ar?: string } | null | undefined;
export type PublicCard = {
  name: Bi;
  location: Bi;
  cover: string | null;
  priceMinor: string | null;
  fromPriceMinor: string | null;
  bedrooms: number | null;
  area: string | null;
  type: string | null;
  status: string;
};
export type PublicView = {
  kind: "developers" | "compounds" | "units";
  lang: "ar" | "en";
  name: Bi;
  parent: Bi;
  status: string;
  priceMinor: string | null;
  fromPriceMinor: string | null;
  area: string | null;
  bedrooms: number | null;
  bathrooms: number | null;
  type: string | null;
  listing: string | null;
  finishing: string | null;
  deliveryYear: number | null;
  location: Bi;
  description: Bi;
  photos: string[];
  logo: string | null;
  floorPlan: string | null;
  masterPlan: string | null;
  brochure: string | null;
  map: string | null;
  paymentPlans: {
    name: Bi;
    years: number | null;
    downPercent: number | null;
  }[];
  facilities: string[];
  available: number;
  children: PublicCard[];
  childrenTotal: number;
};

const escape = (value: unknown) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        ch
      ]!,
  );
const safeUrl = (u: string | null | undefined) =>
  typeof u === "string" && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null;

const WORDS: Record<string, [string, string]> = {
  developers: ["Developer", "مطوّر"],
  compounds: ["Compound", "كمباوند"],
  units: ["Unit", "وحدة"],
  price: ["Price", "السعر"],
  from: ["Starting from", "يبدأ من"],
  area: ["Area", "المساحة"],
  bedrooms: ["Bedrooms", "غرف النوم"],
  bathrooms: ["Bathrooms", "الحمامات"],
  type: ["Type", "النوع"],
  finishing: ["Finishing", "التشطيب"],
  delivery: ["Delivery", "الاستلام"],
  listing: ["Sale type", "نوع البيع"],
  status: ["Status", "الحالة"],
  location: ["Location", "الموقع"],
  about: ["About", "نبذة"],
  photos: ["Photos", "الصور"],
  plans: ["Payment plans", "خطط السداد"],
  years: ["years", "سنوات"],
  down: ["down payment", "مقدم"],
  noDown: ["No down payment", "بدون مقدم"],
  facilities: ["Facilities", "المرافق"],
  files: ["Files", "الملفات"],
  floorPlan: ["Floor plan", "مخطط الوحدة"],
  masterPlan: ["Master plan", "المخطط العام"],
  brochure: ["Brochure", "البروشور"],
  map: ["Open in Maps", "افتح على الخريطة"],
  compounds_list: ["Compounds", "الكمباوندات"],
  units_list: ["Available units", "الوحدات المتاحة"],
  more: ["more", "أخرى"],
  available: ["available units", "وحدة متاحة"],
  sqm: ["m²", "م²"],
  unavailable: [
    "This listing is no longer available.",
    "هذا العرض لم يعد متاحًا.",
  ],
};
const VALUES: Record<string, [string, string]> = {
  launch: ["New launch", "إطلاق جديد"],
  offer: ["Offer", "عرض"],
  selling: ["Selling", "متاح للبيع"],
  resale: ["Resale", "إعادة بيع"],
  sold: ["Sold", "مباع"],
  soon: ["Coming soon", "قريبًا"],
  available: ["Available", "متاحة"],
  hold: ["On hold", "محجوزة مؤقتًا"],
  reserved: ["Reserved", "محجوزة"],
  under_contract: ["Under contract", "تحت التعاقد"],
  primary: ["Primary", "من المطوّر"],
  rental: ["Rental", "إيجار"],
  apt: ["Apartment", "شقة"],
  villa: ["Villa", "فيلا"],
  chalet: ["Chalet", "شاليه"],
  townhouse: ["Townhouse", "تاون هاوس"],
  twinhouse: ["Twin house", "توين هاوس"],
  studio: ["Studio", "استوديو"],
  office: ["Office", "مكتب"],
  retail: ["Retail", "محل"],
  duplex: ["Duplex", "دوبلكس"],
  clinic: ["Clinic", "عيادة"],
  penthouse: ["Penthouse", "بنتهاوس"],
  loft: ["Loft", "لوفت"],
  cabin: ["Cabin", "كابينة"],
  family_house: ["Family house", "منزل عائلي"],
  other: ["Other", "أخرى"],
};

function money(minor: string | null, lang: "ar" | "en") {
  if (!minor || !/^\d+$/.test(minor)) return null;
  const pounds = Number(BigInt(minor) / 100n);
  const n = new Intl.NumberFormat(lang === "ar" ? "ar-EG" : "en-US").format(
    pounds,
  );
  return lang === "ar" ? `${n} ج.م` : `EGP ${n}`;
}

export function catalogSharePage(v: PublicView, url: string) {
  const ar = v.lang === "ar";
  const w = (k: string) => (ar ? WORDS[k]![1] : WORDS[k]![0]);
  const val = (k: string | null | undefined) =>
    k ? (VALUES[k] ? (ar ? VALUES[k]![1] : VALUES[k]![0]) : k) : null;
  const text = (b: Bi) => ((ar ? b?.ar || b?.en : b?.en || b?.ar) ?? "").trim();
  const name = text(v.name) || w(v.kind);
  const parent = text(v.parent);
  const place = text(v.location);
  const price =
    v.kind === "units"
      ? money(v.priceMinor, v.lang)
      : money(v.fromPriceMinor, v.lang);
  const priceLabel = v.kind === "units" ? w("price") : w("from");
  const about = text(v.description);
  const photos = v.photos.map(safeUrl).filter((x): x is string => !!x);
  const cover = photos[0] ?? safeUrl(v.logo);
  const summary = [
    parent,
    place,
    price ? `${priceLabel} ${price}` : "",
    v.bedrooms != null && v.kind === "units"
      ? `${v.bedrooms} ${w("bedrooms")}`
      : "",
    v.area && v.kind === "units" ? `${Number(v.area)} ${w("sqm")}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const facts: [string, string | null][] =
    v.kind === "units"
      ? [
          [w("type"), val(v.type)],
          [w("area"), v.area ? `${Number(v.area)} ${w("sqm")}` : null],
          [w("bedrooms"), v.bedrooms != null ? String(v.bedrooms) : null],
          [w("bathrooms"), v.bathrooms != null ? String(v.bathrooms) : null],
          [w("finishing"), v.finishing],
          [w("delivery"), v.deliveryYear ? String(v.deliveryYear) : null],
          [w("listing"), val(v.listing)],
          [w("status"), val(v.status)],
        ]
      : v.kind === "compounds"
        ? [
            [w("status"), val(v.status)],
            [w("available"), v.available ? String(v.available) : null],
          ]
        : [];
  const factRows = facts
    .filter(([, x]) => x)
    .map(
      ([k, x]) =>
        `<div class="fact"><span>${escape(k)}</span><b>${escape(x)}</b></div>`,
    )
    .join("");

  const plans = v.paymentPlans
    .map((p) => {
      const bits = [
        p.years ? `${p.years} ${w("years")}` : "",
        p.downPercent
          ? `${p.downPercent}% ${w("down")}`
          : p.downPercent === 0
            ? w("noDown")
            : "",
      ].filter(Boolean);
      return bits.length
        ? `<li><b>${escape(text(p.name) || w("plans"))}</b> ${escape(bits.join(" · "))}</li>`
        : "";
    })
    .filter(Boolean)
    .join("");

  const files = (
    [
      [w("floorPlan"), safeUrl(v.floorPlan)],
      [w("masterPlan"), safeUrl(v.masterPlan)],
      [w("brochure"), safeUrl(v.brochure)],
    ] as [string, string | null][]
  )
    .filter(([, u]) => u)
    .map(
      ([k, u]) =>
        `<a class="file" href="${escape(u)}" target="_blank" rel="noopener">${escape(k)}</a>`,
    )
    .join("");
  const mapLink = safeUrl(v.map);

  const cards = v.children
    .map((c) => {
      const img = safeUrl(c.cover);
      const cp =
        money(c.priceMinor, v.lang) ??
        (c.fromPriceMinor
          ? `${w("from")} ${money(c.fromPriceMinor, v.lang)}`
          : null);
      const line = [
        val(c.type),
        c.bedrooms != null ? `${c.bedrooms} ${w("bedrooms")}` : "",
        c.area ? `${Number(c.area)} ${w("sqm")}` : "",
        text(c.location),
      ]
        .filter(Boolean)
        .join(" · ");
      return `<div class="card">${img ? `<img src="${escape(img)}" alt="" loading="lazy">` : `<div class="ph"></div>`}<div class="cb"><b>${escape(text(c.name) || w(v.kind === "developers" ? "compounds" : "units"))}</b>${line ? `<small>${escape(line)}</small>` : ""}${cp ? `<span class="pr">${escape(cp)}</span>` : ""}</div></div>`;
    })
    .join("");
  const childTitle =
    v.kind === "developers" ? w("compounds_list") : w("units_list");
  const more = v.childrenTotal - v.children.length;

  const meta = (p: string, c: string) =>
    `<meta property="${p}" content="${escape(c)}">`;
  const head =
    `<title>${escape(name)}</title>` +
    `<meta name="description" content="${escape(summary)}">` +
    meta("og:title", name) +
    meta("og:type", "website") +
    meta("og:url", url) +
    (summary ? meta("og:description", summary.slice(0, 200)) : "") +
    (cover ? meta("og:image", cover) : "") +
    `<meta name="twitter:card" content="summary_large_image">`;

  const body =
    (cover
      ? `<img class="hero" src="${escape(cover)}" alt="${escape(name)}">`
      : "") +
    `<header><span class="kind">${escape(w(v.kind))}</span><h1>${escape(name)}</h1>` +
    (parent || place
      ? `<p class="sub">${escape([parent, place].filter(Boolean).join(" · "))}</p>`
      : "") +
    (price
      ? `<p class="price"><small>${escape(priceLabel)}</small> ${escape(price)}</p>`
      : "") +
    `</header>` +
    (factRows ? `<section class="facts">${factRows}</section>` : "") +
    (about
      ? `<section><h2>${escape(w("about"))}</h2><p class="about" dir="auto">${escape(about)}</p></section>`
      : "") +
    (plans
      ? `<section><h2>${escape(w("plans"))}</h2><ul class="plans">${plans}</ul></section>`
      : "") +
    (v.facilities.length
      ? `<section><h2>${escape(w("facilities"))}</h2><p class="tags">${v.facilities.map((f) => `<span>${escape(f)}</span>`).join("")}</p></section>`
      : "") +
    (photos.length > 1
      ? `<section><h2>${escape(w("photos"))}</h2><div class="gallery">${photos
          .slice(1, 25)
          .map((p) => `<img src="${escape(p)}" alt="" loading="lazy">`)
          .join("")}</div></section>`
      : "") +
    (cards
      ? `<section><h2>${escape(childTitle)}</h2><div class="cards">${cards}</div>${more > 0 ? `<p class="more">+${more} ${escape(w("more"))}</p>` : ""}</section>`
      : "") +
    (files || mapLink
      ? `<section class="links">${files}${mapLink ? `<a class="file" href="${escape(mapLink)}" target="_blank" rel="noopener">${escape(w("map"))}</a>` : ""}</section>`
      : "");
  return shell(v.lang, head, body);
}

export const catalogUnavailablePage = () =>
  shell(
    "ar",
    "<title>غير متاح · Not available</title>",
    `<section><p class="about">${escape(WORDS.unavailable![1])}</p><p class="about" dir="ltr">${escape(WORDS.unavailable![0])}</p></section>`,
  );

function shell(lang: "ar" | "en", head: string, body: string) {
  return `<!doctype html><html lang="${lang}" dir="${lang === "ar" ? "rtl" : "ltr"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">${head}<style>
:root{color-scheme:light}
body{margin:0;background:#f4f4f0;color:#111114;font:16px/1.65 system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif}
main{max-width:760px;margin:0 auto;padding:16px 16px 40px}
.hero{display:block;width:100%;aspect-ratio:16/10;object-fit:cover;border-radius:18px;background:#e7e7e1}
header{background:#fff;border-radius:18px;padding:18px 20px;margin:12px 0}
.kind{display:inline-block;font-size:12px;font-weight:600;letter-spacing:.02em;background:#c8f169;color:#111114;border-radius:999px;padding:2px 10px}
h1{font-size:24px;line-height:1.3;margin:8px 0 4px;text-wrap:balance}
h2{font-size:15px;margin:0 0 10px}
.sub{margin:0;color:#5f5f66}
.price{margin:10px 0 0;font-size:20px;font-weight:700}
.price small{font-size:13px;font-weight:500;color:#5f5f66}
section{background:#fff;border-radius:18px;padding:16px 20px;margin:0 0 12px}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.fact{background:#f4f4f0;border-radius:12px;padding:10px 12px;display:flex;flex-direction:column}
.fact span{font-size:12.5px;color:#5f5f66}
.about{white-space:pre-wrap;overflow-wrap:anywhere;margin:0}
.plans{margin:0;padding-inline-start:18px}
.tags{display:flex;flex-wrap:wrap;gap:6px;margin:0}
.tags span{background:#f4f4f0;border-radius:999px;padding:3px 10px;font-size:13.5px}
.gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}
.gallery img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:10px;background:#e7e7e1}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px}
.card{border:1px solid #e7e7e1;border-radius:14px;overflow:hidden;display:flex;flex-direction:column;min-width:0}
.card img,.card .ph{width:100%;aspect-ratio:16/10;object-fit:cover;background:#e7e7e1}
.cb{padding:10px 12px;display:flex;flex-direction:column;gap:2px;min-width:0}
.cb small{color:#5f5f66;overflow-wrap:anywhere}
.pr{font-weight:700}
.more{margin:10px 0 0;color:#5f5f66}
.links{display:flex;flex-wrap:wrap;gap:8px}
.file{display:inline-block;background:#111114;color:#fff;text-decoration:none;border-radius:999px;padding:8px 16px;font-size:14px}
</style></head><body><main>${body}</main></body></html>`;
}
