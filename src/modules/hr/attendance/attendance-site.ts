/** The company's attendance site: where check-in is allowed, and how to read a
 * Google Maps link into coordinates. Geometry is in metres on a local flat
 * projection, accurate at building scale. */

export type LatLng = { lat: number; lng: number };
export type Site = {
  lat: number;
  lng: number;
  /** Outline drawn around the building; null means a circle of radiusM. */
  polygon: LatLng[] | null;
  radiusM: number;
  /** Extra distance accepted around the area, for indoor GPS error. */
  marginM: number;
};

const EARTH_M = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Metres between two points (haversine). */
export function distanceM(a: LatLng, b: LatLng) {
  const dLat = rad(b.lat - a.lat),
    dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Projects to metres around an origin (fine within a few kilometres). */
function project(origin: LatLng, p: LatLng) {
  return {
    x: rad(p.lng - origin.lng) * EARTH_M * Math.cos(rad(origin.lat)),
    y: rad(p.lat - origin.lat) * EARTH_M,
  };
}

function inside(poly: { x: number; y: number }[], x: number, y: number) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!,
      b = poly[j]!;
    if (
      a.y > y !== b.y > y &&
      x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x
    )
      hit = !hit;
  }
  return hit;
}

function toSegment(
  p: { x: number; y: number },
  a: { x: number; y: number },
  b: { x: number; y: number },
) {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    len = dx * dx + dy * dy;
  const t = len
    ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len))
    : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** How far a point is from the site's area: 0 inside it. */
export function distanceFromSite(site: Site, p: LatLng) {
  if (site.polygon && site.polygon.length >= 3) {
    const origin = { lat: site.lat, lng: site.lng };
    const poly = site.polygon.map((v) => project(origin, v)),
      q = project(origin, p);
    if (inside(poly, q.x, q.y)) return 0;
    let best = Infinity;
    for (let i = 0; i < poly.length; i++)
      best = Math.min(
        best,
        toSegment(q, poly[i]!, poly[(i + 1) % poly.length]!),
      );
    return best;
  }
  return Math.max(
    0,
    distanceM({ lat: site.lat, lng: site.lng }, p) - site.radiusM,
  );
}

const valid = (lat: number, lng: number) =>
  Number.isFinite(lat) &&
  Number.isFinite(lng) &&
  Math.abs(lat) <= 90 &&
  Math.abs(lng) <= 180 &&
  !(lat === 0 && lng === 0);

/** Coordinates written in a Google Maps link, or null. The place's own pin
 * (!3d…!4d…) wins over the map view (@…), which can be off-centre. */
export function coordinatesFromMapsUrl(
  raw: string,
): (LatLng & { label: string | null }) | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const text = decodeURIComponent(url.href);
  const num = "(-?\\d{1,3}(?:\\.\\d+)?)";
  const label = (() => {
    const m = url.pathname.match(/\/maps\/place\/([^/]+)/);
    return m
      ? decodeURIComponent(m[1]!).replace(/\+/g, " ").trim() || null
      : null;
  })();
  const tries = [
    new RegExp(`!3d${num}!4d${num}`),
    new RegExp(`[?&](?:q|query|ll|destination|center)=${num},\\s*${num}`),
    new RegExp(`/place/${num},\\s*${num}`),
    new RegExp(`@${num},${num}`),
  ];
  for (const re of tries) {
    const m = text.match(re);
    if (m) {
      const lat = Number(m[1]),
        lng = Number(m[2]);
      if (valid(lat, lng)) return { lat, lng, label };
    }
  }
  return null;
}

/** Only Google Maps hosts are followed when resolving a short link. */
export function isMapsHost(host: string) {
  const h = host.toLowerCase();
  return (
    h === "maps.app.goo.gl" ||
    h === "goo.gl" ||
    h === "g.co" ||
    /^(www\.|maps\.)?google\.[a-z.]{2,6}$/.test(h)
  );
}

/** Reads a Google Maps link, following short links (maps.app.goo.gl) to the
 * full address. Never follows anything outside Google Maps. */
export async function resolveMapsUrl(
  raw: string,
  fetcher: typeof fetch = fetch,
): Promise<(LatLng & { label: string | null }) | null> {
  let current = raw.trim();
  for (let hop = 0; hop < 5; hop++) {
    const direct = coordinatesFromMapsUrl(current);
    if (direct) return direct;
    let url: URL;
    try {
      url = new URL(current);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || !isMapsHost(url.hostname)) return null;
    const res = await fetcher(url.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    const next = res.headers.get("location");
    if (!next) return null;
    current = new URL(next, url).href;
  }
  return null;
}
