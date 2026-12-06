import "server-only";
import { activitiesHeaders, HOTELBEDS_BASE_URL } from "@/lib/stays/hotelbeds-auth";
import { haversineKm } from "@/lib/stays/hotelbeds";
import { getSupabaseAdmin } from "@/lib/supabase";
import { logDiag } from "@/lib/diag";
import { mockSearchAttractions } from "./mock";
import { classifyAttraction, tierCounts } from "./classify";
import type {
  AttractionCategory,
  AttractionModality,
  AttractionOffer,
  AttractionQuery,
} from "./types";

// Real Hotelbeds Activities provider (the swap file). Near-clone of the stays
// hotelbeds provider: cache-first (attraction_search_cache, 24h), a 45/day guard
// shy of the 50/day evaluation limit (its OWN Activities key/quota, separate
// from Hotels), and a graceful fallback to the seeded mock when the guard trips
// or the API errors — the mock's "mock-" ids re-label the cards as test data.
// Browse/recommend only: Availability/Search + Content, no CheckRate/Booking
// (so no certification). Auth reuses the shared SHA-256 signer via
// activitiesHeaders(). The EXACT request-filter + response-field paths are
// confirmed on the first live call (logged via the `activity_api_fields` diag);
// the cache/guard/fallback/mapping skeleton is provider-final.

const DAILY_CALL_BUDGET = 45;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ITEMS_PER_PAGE = 40;
const DEFAULT_PAX_AGE = 30;
const FETCH_TIMEOUT_MS = 8000; // abort a slow/hung Activities call → fast fallback

// ── Cache + budget guard (best-effort; the app still works if Supabase is down)
// Key prefix carries a GENERATION ("hba7" since offers now carry the
// private-tour flag — an hba6 row would serve unflagged offers and quietly
// empty the "Private tours" chip) so a mapping change invalidates stale
// cached offers without a migration. The quota counter matches "hba_|%", where
// the underscore is EXACTLY one char, so a generation bump can never blind the
// daily guard — the trap the stays counter hit on hb1→hb2.
function cacheKey(query: AttractionQuery): string {
  return [
    "hba7",
    (query.latitude ?? 0).toFixed(2),
    (query.longitude ?? 0).toFixed(2),
    query.from,
    query.to,
    query.category ?? "all",
    query.priceLevel ?? "any",
    (query.keyword ?? "").toLowerCase().slice(0, 24),
  ].join("|");
}

async function cacheGet(key: string): Promise<AttractionOffer[] | null> {
  try {
    const { data } = await getSupabaseAdmin()
      .from("attraction_search_cache")
      .select("offers, created_at")
      .eq("key", key)
      .single();
    if (!data) return null;
    if (Date.now() - Date.parse(data.created_at) > CACHE_TTL_MS) return null;
    return data.offers as AttractionOffer[];
  } catch {
    return null;
  }
}

async function cachePut(key: string, offers: AttractionOffer[]): Promise<void> {
  try {
    await getSupabaseAdmin()
      .from("attraction_search_cache")
      .upsert({ key, offers, created_at: new Date().toISOString() });
  } catch {
    /* best-effort */
  }
}

/** Live Activities calls today, against the shared 50/day quota. Each live
 *  SEARCH costs TWO calls (availability + the batched content prefetch), and
 *  each writes one "hba…" search row → count those rows double. Single-code
 *  content fallbacks (src:"single") cost one call each; batch-written content
 *  rows (src:"batch") ride the search's second call and must NOT add more. */
async function liveCallsToday(): Promise<number> {
  try {
    const midnight = new Date();
    midnight.setUTCHours(0, 0, 0, 0);
    const admin = getSupabaseAdmin();
    const [search, content] = await Promise.all([
      admin
        .from("attraction_search_cache")
        .select("key", { count: "exact", head: true })
        // Generation rows only ("hba1|", "hba4|", …): the underscore matches
        // EXACTLY one char, so captured-modality rows ("hbamod|") never
        // inflate the call count.
        .like("key", "hba_|%")
        .gte("created_at", midnight.toISOString()),
      admin
        .from("attraction_content_cache")
        .select("code", { count: "exact", head: true })
        .eq("content->>src", "single")
        .gte("created_at", midnight.toISOString()),
    ]);
    return (search.count ?? 0) * 2 + (content.count ?? 0);
  } catch {
    return 0;
  }
}

// ── Response mapping (defensive; field paths confirmed on the first live call)
// Shapes per the docs + a working integration (confirmed 2026-07-22 research):
// name/description live under `content`, the from-price is `amountsFrom`
// (PLURAL — a number or an array of pax amounts), currency is `currencyName`,
// duration rides each modality. All optional/defensive — the trace's rawSample
// verifies against reality.
/** One pax-type band, as real responses carry it (measured 2026-12-03):
 *  `{paxType:"ADULT", ageFrom:13, ageTo:999, amount:12.69, boxOfficeAmount:17}`
 *  beside `{paxType:"CHILD", ageFrom:4, ageTo:12, amount:6.98, …}`. The type
 *  used to declare `{amount}` alone, which is how a CHILD fare could become a
 *  card's "per person" price unnoticed. `boxOfficeAmount` is the provider's
 *  own RETAIL price per pax. */
type RawPaxAmount = {
  amount?: number;
  paxType?: string;
  ageFrom?: number;
  ageTo?: number;
  boxOfficeAmount?: number;
  mandatoryApplyAmount?: boolean;
};
type RawAmountsFrom = number | RawPaxAmount[];
/** `totalAmount` is an OBJECT, not a number (measured 2026-12-03):
 *  `{amount: 92.55, boxOfficeAmount: 99, mandatoryApplyAmount: false}`. While
 *  it was typed `number` the `typeof === "number"` filter discarded every
 *  total, which is why `rateTotals` was empty in every diag row ever written
 *  and why `groupTotal` could never populate — the July 2026 "drop the
 *  booking-total fallback" fix removed a branch already dead from THIS. */
type RawTotalAmount =
  | number
  | { amount?: number; boxOfficeAmount?: number; mandatoryApplyAmount?: boolean };
type RawActivity = {
  code?: string;
  activityCode?: string;
  name?: string | { content?: string };
  geolocation?: { latitude?: number; longitude?: number };
  content?: {
    name?: string;
    description?: string;
    duration?: { value?: number; metric?: string };
    location?: {
      startingPoints?: Array<{
        meetingPoint?: { geolocation?: { latitude?: number; longitude?: number } };
      }>;
      geolocation?: { latitude?: number; longitude?: number };
    };
    segmentation?: Array<{ code?: string; name?: string }>;
  };
  amountsFrom?: RawAmountsFrom;
  modalities?: Array<{
    name?: string;
    amountsFrom?: RawAmountsFrom;
    duration?: { value?: number; metric?: string };
    amount?: { amounts?: RawPaxAmount[] };
    rates?: Array<{
      rateDetails?: Array<{ totalAmount?: RawTotalAmount; paxAmounts?: RawPaxAmount[] }>;
    }>;
  }>;
  currencyName?: string;
  currency?: string;
};

/** The ADULT price, with the provider's retail price beside it.
 *
 *  A traveller reading "from €X per person" reads the price THEY will pay, so
 *  the band has to be chosen by paxType, not by size. Taking the lowest
 *  positive amount (the 2026-07-24 shape of this function, which existed to
 *  skip CHILD rows priced at 0) quietly adopted every NON-zero child fare
 *  instead: measured 2026-12-03, 6 of 13 Paris activities were under-quoted,
 *  worst by EUR 52.96 — "Bateaux Parisiens – Paris Essentiel" showed its
 *  CHILD band (ages 0–11, EUR 39.59) while an adult pays EUR 92.55. Milan and
 *  Berlin looked clean only because their products carry no cheaper band.
 *
 *  Order: cheapest positive ADULT band → else the band reaching the oldest age
 *  (the adult-most one on offer) → else cheapest positive, the old rule. All
 *  37 rows measured that day carry a positive ADULT band, so the fallbacks
 *  guard shapes we have never actually seen. 0/absent is still no price. */
function adultAmount(
  v: RawAmountsFrom | undefined,
): { amount: number; boxOffice?: number } | null {
  if (typeof v === "number") return v > 0 ? { amount: v } : null;
  if (!Array.isArray(v)) return null;
  const priced = v.filter(
    (e): e is RawPaxAmount & { amount: number } =>
      !!e && typeof e.amount === "number" && e.amount > 0,
  );
  if (!priced.length) return null;
  const out = (e: RawPaxAmount & { amount: number }) => ({
    amount: e.amount,
    ...(typeof e.boxOfficeAmount === "number" && e.boxOfficeAmount > 0
      ? { boxOffice: e.boxOfficeAmount }
      : {}),
  });
  const cheapest = (list: Array<RawPaxAmount & { amount: number }>) =>
    list.reduce((lo, e) => (e.amount < lo.amount ? e : lo));

  const adults = priced.filter((e) => (e.paxType ?? "").trim().toUpperCase() === "ADULT");
  if (adults.length) return out(cheapest(adults));
  const aged = priced.filter((e) => typeof e.ageTo === "number");
  if (aged.length) return out(aged.reduce((hi, e) => (e.ageTo! > hi.ageTo! ? e : hi)));
  return out(cheapest(priced));
}

/** The OLD rule — lowest positive across every band, adult or not. Kept for
 *  ONE purpose: the price-shape diag reports it beside the adult amount, so a
 *  single query still spans the historical rows and the gap between the two
 *  stays measurable. Never use it for a displayed price. */
function lowestPositiveAmount(v: RawAmountsFrom | undefined): number | null {
  if (typeof v === "number") return v > 0 ? v : null;
  if (Array.isArray(v)) {
    const nums = v
      .map((x) => x?.amount)
      .filter((n): n is number => typeof n === "number" && n > 0);
    if (nums.length) return Math.min(...nums);
  }
  return null;
}

/** `totalAmount` → its number, accepting both the real object shape and a bare
 *  number (defensive: a provider that simplifies the field keeps working). */
function totalAmountValue(t: RawTotalAmount | undefined): number | null {
  if (typeof t === "number") return t > 0 ? t : null;
  if (t && typeof t === "object" && typeof t.amount === "number" && t.amount > 0)
    return t.amount;
  return null;
}

/** Diagnostics only: pass a provider node through UNINTERPRETED, bounded so a
 *  log row cannot balloon. Non-arrays (a bare `amountsFrom` number) ride as-is
 *  — the point is to see the shape we were given, mapping being exactly what
 *  hid the field identity in the first place. */
function capArray(v: unknown, n: number): unknown {
  return Array.isArray(v) ? v.slice(0, n) : v;
}

/** Activity duration in minutes — ONLY from a metric that genuinely denotes
 *  LENGTH.
 *
 *  A `day` metric is not a duration. "Immersive Audio Walks Paris" reports
 *  {value:1, metric:"days"} = 1440 min, and the card printed "24h" for a
 *  walking tour (the Munich walking tour and the Zurich chocolate tour showed
 *  the same). That is ticket VALIDITY — an open ticket usable any time that
 *  day — not how long the activity takes. Multi-day values are equally unsafe
 *  to render as hours ("48h" for a 2-day trip is nonsense), and an absent or
 *  unrecognised metric has no known unit at all, so its raw value must never
 *  be treated as minutes.
 *
 *  In every one of those cases show NOTHING rather than a wrong number — the
 *  same rule as never inventing a timeline time and never printing a 0 price.
 *  A missing duration costs a line on the card; a wrong one costs trust. */
export function durationMinutesFrom(
  dur?: { value?: number; metric?: string },
): number | undefined {
  const v = dur?.value;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  const metric = dur?.metric?.toLowerCase() ?? "";
  if (metric.startsWith("hour")) return Math.round(v * 60);
  if (metric.startsWith("minute") || metric.startsWith("min")) return Math.round(v);
  return undefined; // day | segment | unknown | absent → not a trustworthy length
}

/** The provider's OWN category label, for DISPLAY — first segmentation entry,
 *  tags stripped and length-capped. Undefined when the provider supplies none,
 *  which is the point: the card then shows no category rather than our inferred
 *  guess. Standing rule (four instances now — coordinates, the facilities
 *  catalog, rooms, and this): before deriving a displayed value, check whether
 *  the provider already supplies it directly. */
function segmentationLabel(raw: RawActivity): string | undefined {
  const first = (raw.content?.segmentation ?? [])
    .map((s) => stripTags(s?.name ?? "").trim())
    .find((n) => n.length > 0);
  return first ? first.slice(0, 40) : undefined;
}

/** Map the provider's OWN taxonomy to our neutral category key.
 *
 *  Reads `content.segmentation` ONLY. The description used to be concatenated
 *  into this signal, which is how an audio WALKING tour whose blurb mentioned a
 *  "show" matched "nightlife" — tested before the "walking" → culture rule — and
 *  shipped that label on the card. Same class as the tuk-tuk filed under
 *  "Food & drink". A blurb is prose about the activity, not a classification of
 *  it, and mixing it in guarantees false positives on any long text.
 *
 *  Every segmentation entry is read, not just the first: an activity tagged
 *  ["Walking tours", "Culture"] should not hinge on array order. */
function toCategory(raw: RawActivity): AttractionCategory {
  const label = (raw.content?.segmentation ?? [])
    .map((s) => (s?.name ?? "").toLowerCase())
    .join(" ");
  const has = (...ws: string[]) => ws.some((w) => label.includes(w));
  if (has("museum", "gallery", "exhibit")) return "museums";
  if (has("food", "wine", "tasting", "culinary", "dinner", "cooking")) return "food";
  if (has("cruise", "sail", "boat", "kayak", "snorkel", "diving", "water")) return "water";
  if (has("night", "bar", "club", "show", "flamenco")) return "nightlife";
  if (has("family", "kids", "children", "zoo", "aquarium")) return "family";
  if (has("hike", "bike", "adventure", "climb", "raft", "quad", "safari")) return "adventure";
  if (has("spa", "wellness", "hammam", "massage")) return "wellness";
  if (has("nature", "park", "garden", "mountain", "day trip", "excursion")) return "outdoors";
  if (has("history", "culture", "old town", "walking", "heritage")) return "culture";
  return "tours";
}

/** Which field a from-price actually came from. The 2026-12-03 Milan round
 *  showed WHY this has to be recorded rather than reasoned about: the whole
 *  stack agreed on 278 and the open question was never "what is the number"
 *  but "which field carried it" — answerable only by logging the winner. */
export type FromPriceSource =
  | "activity.amountsFrom"
  | "modality.amountsFrom"
  | "modality.amount.amounts";

/** The card's "from … per person" price: the ADULT band, never a booking
 *  total and never a cheaper pax type.
 *
 *  `rateDetails.totalAmount` stays out of this path. The 2026-07-24 reasoning
 *  for that was right in spirit and wrong in evidence — see the note on
 *  RawTotalAmount: the field was mistyped, so the branch removed then had
 *  already been dead, and the "private-group total shown as per person"
 *  diagnosis it rested on is DISPROVEN. Measured 2026-12-03, the Milan prices
 *  it was blamed for come from `amountsFrom` entries the provider labels
 *  `paxType: "ADULT"`, age band 6–999, beside a CHILD band at 0 and a per-adult
 *  `boxOfficeAmount` of 315 — a per-adult price, carried faithfully. Those
 *  products are genuinely dear (two are "Private Tour" modalities); that is an
 *  inventory question, not a mapping one. The REAL defect was the opposite:
 *  under-quoting from cheaper pax bands, which `adultAmount` now fixes. */
function firstPrice(raw: RawActivity): number | null {
  return firstPriceWithSource(raw).price;
}

/** firstPrice, plus which field won and the provider's retail price for the
 *  same band. Precedence is unchanged (activity level short-circuits, then the
 *  cheapest modality price); only WHICH band each level yields has changed.
 *  Exported for the unit tests that pin the real response shapes. */
export function firstPriceWithSource(raw: RawActivity): {
  price: number | null;
  source: FromPriceSource | null;
  boxOffice?: number;
} {
  const top = adultAmount(raw.amountsFrom);
  if (top != null)
    return {
      price: top.amount,
      source: "activity.amountsFrom",
      ...(top.boxOffice != null ? { boxOffice: top.boxOffice } : {}),
    };
  let price: number | null = null;
  let source: FromPriceSource | null = null;
  let boxOffice: number | undefined;
  for (const m of raw.modalities ?? []) {
    const mf = adultAmount(m.amountsFrom);
    if (mf != null && (price == null || mf.amount < price)) {
      price = mf.amount;
      source = "modality.amountsFrom";
      boxOffice = mf.boxOffice;
    }
    const ma = adultAmount(m.amount?.amounts);
    if (ma != null && (price == null || ma.amount < price)) {
      price = ma.amount;
      source = "modality.amount.amounts";
      boxOffice = ma.boxOffice;
    }
  }
  if (price != null)
    return {
      price,
      source,
      ...(boxOffice != null ? { boxOffice } : {}),
    };
  return { price, source: price == null ? null : source };
}

/**
 * Map a raw activity's modalities to their compact "rooms" form. Rate
 * semantics stay SEPARATE and labeled: perPerson is the ADULT band (same rule
 * as the card — a modal that quoted a child fare would under-quote exactly as
 * the cards did), groupTotal is the whole-booking total. The UI must never
 * print a groupTotal as a per-person rate; it renders with its own "total for
 * the group" label.
 * Exported for tests.
 */
export function mapModalities(raw: RawActivity): AttractionModality[] {
  const out: AttractionModality[] = [];
  for (const m of raw.modalities ?? []) {
    const name = (m.name ?? "").trim();
    if (!name) continue;
    const perPerson = adultAmount(m.amountsFrom) ?? adultAmount(m.amount?.amounts);
    const pp = perPerson?.amount ?? null;
    const totals = (m.rates ?? [])
      .flatMap((r) => r.rateDetails ?? [])
      .map((d) => totalAmountValue(d.totalAmount))
      .filter((t): t is number => t != null);
    const groupTotal = totals.length ? Math.min(...totals) : null;
    if (pp == null && groupTotal == null) continue; // nothing priceable
    const durMin = durationMinutesFrom(m.duration);
    out.push({
      name: stripTags(name).slice(0, 80),
      ...(pp != null ? { perPerson: Math.round(pp) } : {}),
      // A modality with a per-person rate uses THAT; totalAmount then just
      // reflects the searched pax and would double-display — group-total is
      // only the label when per-person truly doesn't exist (private groups).
      ...(pp == null && groupTotal != null ? { groupTotal: Math.round(groupTotal) } : {}),
      ...(typeof durMin === "number" && durMin > 0 ? { durationMinutes: durMin } : {}),
    });
  }
  // cheapest first: per-person rates before group totals, each ascending
  return out
    .sort(
      (a, b) =>
        (a.perPerson ?? a.groupTotal ?? Number.POSITIVE_INFINITY) -
        (b.perPerson ?? b.groupTotal ?? Number.POSITIVE_INFINITY),
    )
    .slice(0, 8);
}

/** Capture every activity's modalities at search time (option A — the data is
 *  in the availability response we already paid for). One batch upsert of
 *  "hbamod|<code>" rows reusing attraction_search_cache; the detail modal
 *  reads them like the hotel modal reads captured rooms. Best-effort. */
async function captureModalities(raw: RawActivity[]): Promise<void> {
  try {
    const now = new Date().toISOString();
    const rows = raw
      .map((a) => {
        const code = a.code ?? a.activityCode;
        if (!code) return null;
        const modalities = mapModalities(a);
        return modalities.length
          ? { key: `hbamod|${code}`, offers: modalities, created_at: now }
          : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
    if (rows.length) {
      await getSupabaseAdmin().from("attraction_search_cache").upsert(rows);
    }
  } catch {
    /* best-effort — the modal just shows no modality list */
  }
}

/** Captured modalities for one activity (24h relevance, like the search rows).
 *  Null = none captured / stale. */
export async function getCapturedModalities(
  code: string,
): Promise<AttractionModality[] | null> {
  try {
    const { data } = await getSupabaseAdmin()
      .from("attraction_search_cache")
      .select("offers, created_at")
      .eq("key", `hbamod|${code}`)
      .single();
    if (!data) return null;
    if (Date.now() - Date.parse(data.created_at) > CACHE_TTL_MS) return null;
    const list = data.offers as AttractionModality[];
    return Array.isArray(list) && list.length ? list : null;
  } catch {
    return null;
  }
}

function activityGeo(a: RawActivity): { latitude?: number; longitude?: number } | undefined {
  return (
    a.geolocation ??
    a.content?.location?.geolocation ??
    a.content?.location?.startingPoints?.[0]?.meetingPoint?.geolocation
  );
}

/** Content descriptions may carry HTML — plain text only on our cards. Tags
 *  removed, then common entities decoded ("Lakes &amp; Mountain" leaked raw
 *  in a live modal); &amp; is decoded LAST so chains can't double-decode. */
function stripTags(s: string): string {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&(apos|#0?39);/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** The API's currencyName is a WORD ("Euro", "US Dollar") — normalize to the
 *  ISO code our money() formatting expects; 3-letter codes pass through. */
function normalizeCurrency(raw: string | undefined): string {
  if (!raw) return "EUR";
  const v = raw.trim();
  if (/^[A-Z]{3}$/.test(v)) return v;
  const byName: Record<string, string> = {
    euro: "EUR",
    "us dollar": "USD",
    dollar: "USD",
    "pound sterling": "GBP",
    pound: "GBP",
  };
  return byName[v.toLowerCase()] ?? v.toUpperCase().slice(0, 3);
}

function mapActivities(raw: RawActivity[], query: AttractionQuery): AttractionOffer[] {
  const offers: AttractionOffer[] = [];
  for (const a of raw) {
    const code = a.code ?? a.activityCode;
    const name =
      a.content?.name ?? (typeof a.name === "string" ? a.name : a.name?.content);
    if (!code || !name) continue;
    // No positive price anywhere → an honest PRICE-LESS offer (no price line on
    // the card) — never print 0 and never fabricate a number.
    const priced = firstPriceWithSource(a);
    const fromPrice = priced.price;
    const durMin = durationMinutesFrom(
      a.content?.duration ?? a.modalities?.[0]?.duration,
    );
    const geo = activityGeo(a);
    const distanceKm =
      typeof query.latitude === "number" &&
      typeof query.longitude === "number" &&
      typeof geo?.latitude === "number" &&
      typeof geo?.longitude === "number"
        ? Math.round(
            haversineKm(query.latitude, query.longitude, geo.latitude, geo.longitude) * 10,
          ) / 10
        : undefined;
    const description = a.content?.description ? stripTags(a.content.description) : "";
    offers.push({
      id: `hb-${code}`,
      name,
      category: toCategory(a),
      // The provider's own label, shown verbatim on the card. Omitted entirely
      // when segmentation is absent — no category line beats a wrong one.
      ...(segmentationLabel(a) ? { categoryLabel: segmentationLabel(a) } : {}),
      durationMinutes: typeof durMin === "number" && durMin > 0 ? durMin : undefined,
      ...(fromPrice != null ? { fromPrice: Math.round(fromPrice) } : {}),
      // CAPTURED, NOT DISPLAYED — the pricing round owns what to do with the
      // provider's retail price. Unrounded on purpose: no consumer exists yet,
      // so nothing justifies losing precision this early.
      ...(priced.boxOffice != null ? { boxOfficePrice: priced.boxOffice } : {}),
      currency: normalizeCurrency(a.currencyName ?? a.currency),
      distanceKm,
      // Carried through (not just consumed for distanceKm) so the timeline map
      // can pin the activity. Cache generation bumped to hba5 for this.
      ...(typeof geo?.latitude === "number" && typeof geo?.longitude === "number"
        ? { latitude: geo.latitude, longitude: geo.longitude }
        : {}),
      // summary comes from the content description when present; the model
      // rewrites it into the reply language when authoring the block.
      summary: description ? description.slice(0, 140) : undefined,
    });
  }
  // cheapest first; price-less offers sort last
  offers.sort(
    (a, b) =>
      (a.fromPrice ?? Number.POSITIVE_INFINITY) -
      (b.fromPrice ?? Number.POSITIVE_INFINITY),
  );
  return offers;
}

type FetchResult = {
  offers: AttractionOffer[];
  status: number;
  bodyBytes: number;
  activityCount: number;
  mapped: number;
  firstKeys: string[];
  quotaHeaders: Record<string, string>;
  contentPrefetched: number;
  /** Wall-clock of the batch CONTENT call alone, so the search's total can be
   *  split into availability vs content — two different problems with two
   *  different fixes, indistinguishable while the trace carried one number. */
  contentMs: number;
  /** Distinct provider segmentation labels in this response. We localize these
   *  for display (SEGMENT_LABELS in message-parts), but have observed NONE so
   *  far because the cache stores mapped offers rather than the raw response —
   *  so the trace is the only way to learn the real taxonomy. Populate the
   *  translation map from these rows instead of guessing at it. */
  segments: string[];
};

/** Any quota/rate-limit-ish response headers — the docs document neither the
 *  daily-quota reset time nor quota headers, so we observe what's really sent. */
function quotaishHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (/quota|limit|remaining|reset|retry/i.test(k)) out[k] = v;
  });
  return out;
}

async function fetchActivities(query: AttractionQuery, key: string): Promise<FetchResult> {
  // Request shape per the docs + a working integration (2026-07-22 research):
  // the availability path carries the /availability suffix, the GPS filter is
  // EXACTLY {type,latitude,longitude} (Activities has NO radius/unit — the API
  // scopes by the containing destination), paxes is MANDATORY, filters cannot
  // mix gps with destination.
  const body = {
    filters: [
      {
        searchFilterItems: [
          {
            type: "gps",
            latitude: query.latitude,
            longitude: query.longitude,
          },
        ],
      },
    ],
    from: query.from,
    to: query.to,
    language: "en",
    paxes: [{ age: DEFAULT_PAX_AGE }],
    pagination: { itemsPerPage: ITEMS_PER_PAGE, page: 1 },
    order: "DEFAULT",
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${HOTELBEDS_BASE_URL}/activity-api/3.0/activities/availability`, {
      method: "POST",
      headers: activitiesHeaders(),
      body: JSON.stringify(body),
      cache: "no-store",
      signal: controller.signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      // Carry status + quota headers + body up so the trace records the real
      // HTTP failure (the mock:error trace logs this message verbatim).
      throw new Error(
        `Hotelbeds activities HTTP ${res.status} ${JSON.stringify(quotaishHeaders(res))}: ${rawText.slice(0, 300)}`,
      );
    }
    const data = JSON.parse(rawText) as { activities?: RawActivity[] };
    const rawActivities = Array.isArray(data.activities) ? data.activities : [];
    let offers: AttractionOffer[] = [];
    try {
      offers = mapActivities(rawActivities, query);
    } catch (mapErr) {
      console.error("mapActivities threw:", mapErr);
    }
    // TEMP: per-modality price shape — the evidence base for "is this number
    // per person or a whole-service price?". One row per activity (the shape
    // the 2026-07/2026-12 rows already use, so a single query spans both).
    //
    // EVERY activity, not the first 3 (2026-12-03): the Milan round needed
    // "systematic or one bad row?" and a 3-row sample cannot answer it for a
    // 40-item page — it only happened to suffice because that search returned
    // exactly 3. Writes run in parallel; logDiag is best-effort and never
    // throws, so a slow diag can neither fail nor serialize the search.
    //
    // The RAW nodes ride along deliberately, mapped values having proved
    // insufficient: `rateTotals` was empty in all seven historical rows, and
    // `amount.amounts` was never logged at all, so the field that actually
    // carried 278.35 could only be inferred. `amountsFrom` entries are
    // per-pax-type in the docs — the raw node shows whether real responses
    // carry paxType/age qualifiers (per-person) or a bare service amount, and
    // `paxAmounts` (typed `unknown`, never parsed) is the provider's own
    // per-pax breakdown: the second independent number this diagnosis lacked.
    await Promise.all(
      rawActivities.map((a) => {
        const modalities = (a.modalities ?? []).slice(0, 6).map((m) => ({
          name: (m.name ?? "?").slice(0, 60),
          // Both rules, side by side: the historical lowest-positive and the
          // ADULT band now displayed. Their difference IS the under-quote, so
          // one query measures the regression rather than arguing about it.
          perPersonMin: lowestPositiveAmount(m.amountsFrom),
          perPersonAdult: adultAmount(m.amountsFrom)?.amount ?? null,
          rateTotals: (m.rates ?? [])
            .flatMap((r) => r.rateDetails ?? [])
            .map((d) => totalAmountValue(d.totalAmount))
            .filter((t): t is number => t != null)
            .slice(0, 4),
          // Untouched provider nodes, bounded so one row cannot balloon.
          rawAmountsFrom: capArray(m.amountsFrom, 6),
          rawAmount: m.amount ? { amounts: capArray(m.amount.amounts, 6) } : null,
          rawRates: (m.rates ?? []).slice(0, 3).map((r) => ({
            rateDetails: (r.rateDetails ?? []).slice(0, 3).map((d) => ({
              totalAmount: d.totalAmount,
              paxAmounts: capArray(d.paxAmounts, 6),
            })),
          })),
        }));
        const mapped = firstPriceWithSource(a);
        return logDiag("activity_price_shape", {
          code: a.code ?? a.activityCode,
          name: (typeof a.name === "string" ? a.name : a.content?.name)?.slice(0, 60),
          topAmountsFromMin: lowestPositiveAmount(a.amountsFrom),
          topAdultAmount: adultAmount(a.amountsFrom)?.amount ?? null,
          modalities,
          mappedFromPrice: mapped.price,
          // WHICH field won — the question this round exists to answer.
          priceSource: mapped.source,
          // Captured for the pricing round; nothing displays it yet.
          boxOfficeAmount: mapped.boxOffice ?? null,
          rawTopAmountsFrom: capArray(a.amountsFrom, 6),
        });
      }),
    );
    // Option A: modalities ride the availability response we already paid for
    // — captured per activity, zero extra API calls (the modal's "rooms").
    await captureModalities(rawActivities);
    // Batch-prefetch the stack's content (images/descriptions) in ONE call —
    // cards and the modal then read the permanent cache instead of firing a
    // live call each. Best-effort; the single-code fallback covers misses.
    //
    // This now runs BEFORE cachePut, because the DESCRIPTION is a private-tour
    // signal and the offer cannot carry it: measured 2026-12-03, the 140-char
    // `summary` adds ZERO classifications over the name while the full
    // description adds 4 (Berlin's EUR 818 / 724 / 467 tours). The content is
    // already paid for in this same call — reading it here rather than
    // dropping it is the standing "the provider already supplies it" rule.
    const tContent = Date.now();
    const prefetch = await prefetchActivityContent(offers.map((o) => o.id.slice(3)));
    const contentPrefetched = prefetch.count;
    // The 2.8s p50 of a live search is useless as one number: availability and
    // the batch content call are different problems with different fixes.
    const contentMs = Date.now() - tContent;

    // ── Private-tour classification (see lib/attractions/classify.ts) ──
    // The modality OBJECTS, not just their names: a mixed product needs the
    // private option's price for the card's tag.
    const modalitiesByCode = new Map<string, AttractionModality[]>();
    for (const a of rawActivities) {
      const code = a.code ?? a.activityCode;
      if (code) modalitiesByCode.set(code, mapModalities(a));
    }
    const signals: Record<string, number> = {};
    offers = offers.map((o) => {
      const code = o.id.slice(3);
      const c = classifyAttraction({
        name: o.name,
        modalities: modalitiesByCode.get(code),
        description: prefetch.descriptions[code],
      });
      if (c.private && c.signal) {
        signals[c.signal] = (signals[c.signal] ?? 0) + 1;
        return { ...o, private: true };
      }
      if (c.alsoPrivateFrom != null) {
        // Counted as regular — the tag is not a tier.
        signals.mixed = (signals.mixed ?? 0) + 1;
        return { ...o, alsoPrivateFrom: c.alsoPrivateFrom };
      }
      return o;
    });
    // A silent misclassification should be one SQL query away. `signals` says
    // WHICH of the provider's words fired, so a rule that starts over- or
    // under-matching is visible before a user runs into it.
    // Kind is SIGNALS, not tiering: this row answers "which of the provider's
    // words fired", over the whole mapped set. The route owns
    // `attraction_tiering`, which records the mapped AND the capped counts —
    // only the route knows the cap, and one row carrying both is what stops
    // the two being read as each other.
    await logDiag("attraction_private_signals", {
      destination: query.destination,
      ...tierCounts(offers),
      signals,
      // Descriptions missing (content 403 / quota) degrade classification to
      // name+modality — worth knowing when the counts look thin.
      withDescription: Object.keys(prefetch.descriptions).length,
    });

    await cachePut(key, offers);
    return {
      offers,
      status: res.status,
      bodyBytes: rawText.length,
      activityCount: rawActivities.length,
      mapped: offers.length,
      firstKeys: rawActivities[0] ? Object.keys(rawActivities[0]) : [],
      quotaHeaders: quotaishHeaders(res),
      contentPrefetched,
      contentMs,
      segments: [
        ...new Set(
          rawActivities.flatMap((a) =>
            (a.content?.segmentation ?? [])
              .map((s) => (s?.name ?? "").trim())
              .filter((n) => n.length > 0),
          ),
        ),
      ].slice(0, 25),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Every search leaves EXACTLY ONE `attraction_search_trace` diag row with its
 * `source` and full outcome — a silent fallback (serving mock while reporting
 * success) is the very thing the diag rule exists to prevent. If NO trace at
 * all appears for a search, the hotelbeds case isn't running (stale build or
 * ATTRACTION_PROVIDER not set) — which is itself the diagnosis.
 */
export async function hotelbedsSearchAttractions(
  query: AttractionQuery,
): Promise<AttractionOffer[]> {
  const t0 = Date.now();
  // INSTRUMENT THE INPUT, NOT JUST THE OUTCOME. `destination` is the model's
  // LABEL; the request is scoped entirely by lat/lon, so a wrong centroid and a
  // genuinely empty market produce identical traces (200, zero activities)
  // unless the coordinates are recorded. London 2026-11-25→12-02 cost a full
  // round trip to this exact blind spot. Same principle as the symmetric
  // write-path rule: log what we SENT alongside what came back.
  const base = {
    destination: query.destination,
    lat: query.latitude,
    lon: query.longitude,
    from: query.from,
    to: query.to,
  };
  try {
    activitiesHeaders(); // throws early when keys are missing
    if (typeof query.latitude !== "number" || typeof query.longitude !== "number") {
      throw new Error("Hotelbeds activities search needs the destination's latitude and longitude.");
    }
    const key = cacheKey(query);

    const cached = await cacheGet(key);
    if (cached) {
      await logDiag("attraction_search_trace", { ...base, source: "cache", count: cached.length, ms: Date.now() - t0 });
      return cached;
    }

    const budgetSpent = await liveCallsToday();
    if (budgetSpent >= DAILY_CALL_BUDGET) {
      const mock = await mockSearchAttractions(query);
      await logDiag("attraction_search_trace", { ...base, source: "mock:guard", budgetSpent, count: mock.length, ms: Date.now() - t0 });
      return mock;
    }

    const r = await fetchActivities(query, key);
    await logDiag("attraction_search_trace", {
      ...base,
      source: r.offers.length > 0 ? "live:real" : "live:empty",
      status: r.status,
      bodyBytes: r.bodyBytes,
      activities: r.activityCount,
      mapped: r.mapped,
      firstKeys: r.firstKeys,
      quotaHeaders: r.quotaHeaders,
      contentPrefetched: r.contentPrefetched,
      // The exact request shape: gps filter (lat/lon are in `base`) with NO
      // radius, plus the two constants that silently decide the result set.
      // A 200-with-zero from a bad paxes looks identical to empty inventory.
      request: { filter: "gps", paxAge: DEFAULT_PAX_AGE, itemsPerPage: ITEMS_PER_PAGE },
      // The provider's real category vocabulary — the evidence base for the
      // display translation map, which is currently seeded with guesses.
      segments: r.segments,
      ms: Date.now() - t0,
    });
    // Honest: a genuine empty live result returns [] (the concierge says
    // nothing's in inventory here). The LOUD trace above distinguishes a real
    // "no activities" from a wrong-request "0 results" while we tune.
    return r.offers;
  } catch (err) {
    console.error("Hotelbeds activities search failed:", err);
    const mock = await mockSearchAttractions(query);
    await logDiag("attraction_search_trace", {
      ...base,
      source: "mock:error",
      message: String(err).slice(0, 400),
      count: mock.length,
      ms: Date.now() - t0,
    });
    return mock;
  }
}

/** The full result set WITHOUT a live call — the show-more pool (cache-only,
 *  never burns quota). Null = expired/absent. Mirrors peekStays. */
export async function hotelbedsPeekAttractions(
  query: AttractionQuery,
): Promise<AttractionOffer[] | null> {
  return cacheGet(cacheKey(query));
}

// ── Content (images + description) — permanent cache (attraction_content_cache),
// mirroring the stays content path. Content-403 (quota) → null, and the modal/
// card show the same honest "couldn't load" fallback as stays.
// Endpoint (confirmed against the docs): the MULTI request —
//   POST /activity-content-api/3.0/activities/  { language, codes:[{activityCode}] }
//   → { activitiesContent: [...] }
// One batched call fetches a whole card stack's content (the simple GET needs a
// modality code we don't track). src on each cached row marks how it was
// fetched ("batch" at search time | "single" fallback) for quota accounting.
export type ActivityContent = {
  images: string[]; // gallery-size URLs (XLARGE-preferred) — the modal
  thumbs?: string[]; // card-size URLs (LARGE2-preferred) — keeps mobile light
  description?: string;
  included?: string[]; // "what's included" — from featureGroups' included items
  excluded?: string[]; // featureGroups' excluded items (cached for later use)
  highlights?: string[]; // from the API's "highligths" (their spelling)
  src?: "batch" | "single";
  /** Content-shape version — bump when the mapper changes so previously cached
   *  rows (e.g. the image-less first generation) refetch ONCE. Mirrors the
   *  hotels CONTENT_VERSION pattern. */
  v?: number;
};
const ACTIVITY_CONTENT_VERSION = 3; // v3: structured media.images[].urls[] extraction

/** Pull image URLs out of the various shapes Hotelbeds content can use.
 *  Accepts absolute URLs under url/path/urls/resource/src/href (the Activities
 *  content commonly carries them under `resource` inside media image sizes),
 *  and image-file relative paths under the same keys (prefixed with the same
 *  photos host the hotels content uses). The unabridged media-shape diag
 *  confirms/refines this against reality. */
const URL_KEYS = new Set(["url", "path", "urls", "resource", "src", "href"]);
const ACTIVITY_PHOTO_BASE = "https://photos.hotelbeds.com/giata/";

function asImageUrl(val: string): string | null {
  if (/^https?:\/\//.test(val)) return val;
  if (/^\/\//.test(val)) return `https:${val}`;
  // relative image path ("act/123/photo.jpg") → same photos host as hotels
  if (/\.(jpe?g|png|webp|gif)(\?|$)/i.test(val) && !/\s/.test(val)) {
    return `${ACTIVITY_PHOTO_BASE}${val.replace(/^\//, "")}`;
  }
  return null;
}

function extractImages(node: unknown): string[] {
  const urls: string[] = [];
  const walk = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach(walk);
    const o = v as Record<string, unknown>;
    for (const [k, val] of Object.entries(o)) {
      if (URL_KEYS.has(k) && typeof val === "string") {
        const u = asImageUrl(val);
        if (u) urls.push(u);
      } else {
        walk(val); // arrays of size-variant objects included — recurse into all
      }
    }
  };
  walk(node);
  return [...new Set(urls)].slice(0, 12);
}

// ── Structured media extraction (shape confirmed from a live activity):
// media.images[] each { visualizationOrder, mimeType, language, urls[] };
// urls[] = one entry per SIZE VARIANT of the SAME image, each
// { dpi, height, width, resource (absolute URL), sizeType }. Pick ONE variant
// per image by sizeType preference so one photo never becomes six slides.
type MediaSizeUrl = { sizeType?: string; resource?: string };
type MediaImage = { visualizationOrder?: number; urls?: MediaSizeUrl[] };

const MODAL_SIZES = ["XLARGE", "LARGE2", "LARGE", "RAW", "MEDIUM"]; // gallery
const CARD_SIZES = ["LARGE2", "LARGE", "XLARGE", "RAW", "MEDIUM"]; // thumbs

export function extractActivityImages(media: unknown, sizePreference: string[]): string[] {
  const images = (media as { images?: MediaImage[] } | undefined)?.images;
  if (!Array.isArray(images)) return [];
  const sorted = [...images].sort(
    (a, b) => (a.visualizationOrder ?? 99) - (b.visualizationOrder ?? 99),
  );
  const out: string[] = [];
  for (const img of sorted) {
    const urls = Array.isArray(img.urls) ? img.urls : [];
    const valid = (u: MediaSizeUrl) =>
      typeof u.resource === "string" && /^https?:\/\//.test(u.resource);
    let pick: string | undefined;
    for (const size of sizePreference) {
      pick = urls.find((u) => u.sizeType === size && valid(u))?.resource;
      if (pick) break;
    }
    if (!pick) pick = urls.find(valid)?.resource; // any size beats no image
    if (pick && !out.includes(pick)) out.push(pick);
  }
  return out.slice(0, 12);
}

/** Collect display strings out of loosely-shaped API list items (strings or
 *  objects with name/description/text). Defensive; tags stripped. */
function collectStrings(node: unknown, cap: number): string[] {
  const out: string[] = [];
  const push = (s: unknown) => {
    if (typeof s === "string" && s.trim() && out.length < cap) {
      const clean = stripTags(s);
      if (clean && !out.includes(clean)) out.push(clean);
    }
  };
  const walk = (v: unknown) => {
    if (out.length >= cap) return;
    if (typeof v === "string") return push(v);
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      push(o.description ?? o.name ?? o.text);
      // dig into nested group arrays (featureGroups → included → …)
      for (const val of Object.values(o)) if (Array.isArray(val)) walk(val);
    }
  };
  walk(node);
  return out;
}

/** Map one raw activitiesContent[] item to our ActivityContent. Images come
 *  from the structured media.images[].urls[] shape (one size variant per
 *  image); the generic walker over the media subtree is the fallback for any
 *  differently-shaped item. */
function mapActivityContentItem(item: Record<string, unknown>): ActivityContent {
  const gallery = extractActivityImages(item.media, MODAL_SIZES);
  const thumbs = extractActivityImages(item.media, CARD_SIZES);
  const content: ActivityContent = {
    images: gallery.length ? gallery : extractImages(item.media),
    ...(thumbs.length ? { thumbs } : {}),
    v: ACTIVITY_CONTENT_VERSION,
  };
  const nested = item.content as Record<string, unknown> | undefined;
  const description = (nested?.description ?? item.description) as string | undefined;
  if (typeof description === "string" && description.trim()) {
    content.description = stripTags(description);
  }
  // featureGroups carry ready-made included/excluded lists (Guide, Bike rental,
  // Train tickets…); "highligths" is the API's own spelling.
  const groups = item.featureGroups as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(groups)) {
    const included = collectStrings(groups.map((g) => g.included).filter(Boolean), 8);
    const excluded = collectStrings(groups.map((g) => g.excluded).filter(Boolean), 8);
    if (included.length) content.included = included;
    if (excluded.length) content.excluded = excluded;
  }
  const highlights = collectStrings(item.highligths ?? item.highlights, 6);
  if (highlights.length) content.highlights = highlights;
  return content;
}

/**
 * ONE multi-request Content call for any number of activity codes (the
 * documented batch form) → { code: content }. Instrumented like the hotels
 * path: activity_content_http on failure (status + quota headers + raw sample),
 * activity_content_fields on the first success (raw shape for mapping tuning).
 */
async function fetchActivityContentMulti(
  codes: string[],
): Promise<Record<string, ActivityContent>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${HOTELBEDS_BASE_URL}/activity-content-api/3.0/activities/`, {
      method: "POST",
      headers: activitiesHeaders(),
      body: JSON.stringify({
        language: "en",
        codes: codes.map((activityCode) => ({ activityCode })),
      }),
      cache: "no-store",
      signal: controller.signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      await logDiag("activity_content_http", {
        status: res.status,
        codes: codes.length,
        headers: quotaishHeaders(res),
        rawSample: rawText.slice(0, 500),
      });
      throw new Error(`Activity content failed: HTTP ${res.status}`);
    }
    const data = JSON.parse(rawText) as { activitiesContent?: Array<Record<string, unknown>> };
    const items = Array.isArray(data.activitiesContent) ? data.activitiesContent : [];
    if (items[0]) {
      await logDiag("activity_content_fields", {
        requested: codes.length,
        got: items.length,
        fields: Object.keys(items[0]),
        sample: JSON.stringify(items[0]).slice(0, 600),
      });
    }
    const byCode: Record<string, ActivityContent> = {};
    for (const item of items) {
      const code = (item.activityCode ?? item.code) as string | undefined;
      if (code) byCode[code] = mapActivityContentItem(item);
    }
    return byCode;
  } finally {
    clearTimeout(timer);
  }
}

/** Batch-prefetch a card stack's content in ONE quota call at search time and
 *  cache it permanently — cards/modal then read the cache (no per-card live
 *  calls). Best-effort: a failure just means the per-card fallback path runs. */
async function prefetchActivityContent(
  codes: string[],
): Promise<{ count: number; descriptions: Record<string, string> }> {
  if (!codes.length) return { count: 0, descriptions: {} };
  try {
    const byCode = await fetchActivityContentMulti(codes);
    const now = new Date().toISOString();
    const rows = Object.entries(byCode).map(([code, content]) => ({
      provider: "hotelbeds",
      code,
      content: { ...content, src: "batch" as const },
      created_at: now,
    }));
    if (rows.length) {
      await getSupabaseAdmin().from("attraction_content_cache").upsert(rows);
    }
    // Hand the descriptions back rather than only writing them away: the
    // private-tour classifier needs the FULL text, and this call already has
    // it in memory.
    const descriptions: Record<string, string> = {};
    for (const [code, content] of Object.entries(byCode)) {
      if (typeof content?.description === "string") descriptions[code] = content.description;
    }
    return { count: rows.length, descriptions };
  } catch (err) {
    console.error("Activity content prefetch failed:", err);
    // Classification degrades to name + modality; it never throws.
    return { count: 0, descriptions: {} };
  }
}

// In-flight dedup: concurrent requests for the same code (card gallery + modal
// open within seconds) share ONE fetch instead of burning quota twice. Module-
// level, so it holds per warm serverless instance — exactly the same-user,
// same-interaction race it exists for.
const inflightContent = new Map<string, Promise<ActivityContent | null>>();

export async function hotelbedsActivityContent(code: string): Promise<ActivityContent | null> {
  // cache-first (permanent). A row from an older content shape (missing or
  // lower v — e.g. the image-less first generation) is a miss ONCE; the
  // refetched row carries the current version, so this can't loop.
  try {
    const { data } = await getSupabaseAdmin()
      .from("attraction_content_cache")
      .select("content")
      .eq("provider", "hotelbeds")
      .eq("code", code)
      .single();
    const cached = data?.content as ActivityContent | undefined;
    if (cached && cached.v === ACTIVITY_CONTENT_VERSION) return cached;
  } catch {
    /* miss → fetch */
  }
  const inflight = inflightContent.get(code);
  if (inflight) return inflight;
  const p = (async (): Promise<ActivityContent | null> => {
    try {
      activitiesHeaders();
      if ((await liveCallsToday()) >= DAILY_CALL_BUDGET) {
        await logDiag("attractions_quota_fallback", { path: "content", code });
        return null; // honest: content unavailable (the modal shows the note)
      }
      const content = (await fetchActivityContentMulti([code]))[code] ?? null;
      if (content) {
        await getSupabaseAdmin()
          .from("attraction_content_cache")
          .upsert({
            provider: "hotelbeds",
            code,
            content: { ...content, src: "single" as const },
            created_at: new Date().toISOString(),
          });
      }
      return content;
    } catch (err) {
      console.error("Hotelbeds activity content failed:", err);
      await logDiag("content_api_error", {
        provider: "hotelbeds-activity",
        code,
        message: String(err).slice(0, 300),
      });
      return null;
    } finally {
      inflightContent.delete(code);
    }
  })();
  inflightContent.set(code, p);
  return p;
}
