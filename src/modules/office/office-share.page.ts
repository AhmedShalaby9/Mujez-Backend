const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch]!,
  );
const shell = (head: string, body: string) =>
  `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">${head}<style>body{margin:0;background:#f4f4f0;color:#111114;font:16px/1.8 system-ui,sans-serif}main{max-width:760px;margin:0 auto;padding:16px}img{display:block;width:100%;height:auto;border-radius:14px;margin-bottom:12px}p{background:#fff;border-radius:14px;padding:18px;margin:0 0 12px;white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body><main>${body}</main></body></html>`;

/** The public property page. It receives photos and description only. */
export function sharePage(photos: string[], description: string) {
  const title = "تفاصيل العقار";
  const meta = (name: string, content: string) =>
    `<meta property="${name}" content="${escape(content)}">`;
  return shell(
    `<title>${title}</title>` +
      meta("og:title", title) +
      meta("og:type", "website") +
      (description ? meta("og:description", description.slice(0, 200)) : "") +
      (photos[0] ? meta("og:image", photos[0]) : ""),
    (description ? `<p dir="auto">${escape(description)}</p>` : "") +
      photos
        .map(
          (src) => `<img src="${escape(src)}" alt="${title}" loading="lazy">`,
        )
        .join(""),
  );
}
export const unavailablePage = () =>
  shell(
    "<title>غير متاح</title>",
    "<p>هذا العقار لم يعد متاحًا.<br>This property is no longer available.</p>",
  );
