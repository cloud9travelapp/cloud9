import "server-only";
import type {
  BudgetLevel,
  Room,
  RoomRate,
  StayAvailabilityCheck,
  StayByNameResult,
  StayOffer,
  StayQuery,
  StayType,
} from "./types";
import { mockSearchStays } from "./mock";
import { HOTELBEDS_BASE_URL, hotelbedsHeaders } from "./hotelbeds-auth";
import {
  getDestinationCode,
  getHotelNameIndex,
  matchHotelName,
} from "./hotelbeds-content";
import { getSupabaseAdmin } from "@/lib/supabase";
import { logDiag } from "@/lib/diag";

// Hotelbeds APItude (Booking API) provider — availability-only in v1: no
// amenities / walking distances (those come from the Content API enrichment,
// a pre-launch roadmap item). Searches by geolocation: the concierge passes
// the destination's coordinates in the tool call (same pattern as IATA codes
// for flights).
//
// Evaluation tier = 50 requests/day, so every live call is cached in Supabase
// (stay_search_cache, 24h TTL) and a daily budget guard falls back to the
// seeded mock — whose "mock-" offer ids make the route re-label the cards as
// test data — instead of burning the quota dry.

const SEARCH_RADIUS_KM = 15;
const MAX_HOTELS = 40; // fetched + cached; cards show at most 8 after filtering
const DAILY_CALL_BUDGET = 45; // stop shy of the 50/day evaluation limit
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Minimal slice of the availability response we consume.
export type HotelbedsRate = {
  net?: string | number;
  boardCode?: string;
  boardName?: string;
};
export type HotelbedsRoom = {
  code?: string;
  name?: string;
  rates?: HotelbedsRate[];
};
export type HotelbedsHotel = {
  code?: number;
  name?: string;
  categoryName?: string;
  zoneName?: string;
  destinationName?: string;
  latitude?: string | number;
  longitude?: string | number;
  minRate?: string | number;
  currency?: string;
  rooms?: HotelbedsRoom[];
};
type HotelbedsAvailability = {
  hotels?: { hotels?: HotelbedsHotel[] };
};

export function starsFrom(categoryName?: string): number {
  const m = /([1-5])/.exec(categoryName ?? "");
  return m ? Number(m[1]) : 0;
}

export function typeFrom(categoryName?: string): StayType {
  const c = (categoryName ?? "").toUpperCase();
  if (c.includes("APART")) return "apartment";
  if (c.includes("HOSTEL")) return "hostel";
  if (c.includes("RESORT")) return "resort";
  if (c.includes("BOUTIQUE")) return "boutique";
  return "hotel";
}

function nightsBetween(checkIn: string, checkOut: string): number {
  const a = Date.parse(`${checkIn}T00:00:00Z`);
  const b = Date.parse(`${checkOut}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 1;
  return Math.max(1, Math.round((b - a) / 86400000));
}

/** Straight-line distance between two coordinates, in km (haversine). */
export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

export function mapHotels(hotels: HotelbedsHotel[], query: StayQuery): StayOffer[] {
  const nights = nightsBetween(query.checkIn, query.checkOut);
  const rooms = Math.max(1, query.rooms ?? 1);
  const offers: StayOffer[] = [];
  for (const h of hotels) {
    const total = Number(h.minRate); // minRate = whole-stay price, often a string
    if (!h.name || !Number.isFinite(total) || total <= 0) continue;
    // Hotel coordinates arrive as strings; the searched point is the city
    // center per the tool contract, so distanceKm = "from center" in v1.
    const hLat = Number(h.latitude);
    const hLon = Number(h.longitude);
    const hasGeo = Number.isFinite(hLat) && Number.isFinite(hLon);
    const distanceKm =
      hasGeo &&
      typeof query.latitude === "number" &&
      typeof query.longitude === "number"
        ? Math.round(haversineKm(query.latitude, query.longitude, hLat, hLon) * 10) / 10
        : undefined;
    offers.push({
      id: `hb-${h.code ?? offers.length}`,
      name: h.name,
      type: typeFrom(h.categoryName),
      area: h.zoneName || h.destinationName || query.destination,
      stars: starsFrom(h.categoryName),
      amenities: [], // availability-only; Content API enrichment is a roadmap item
      distanceKm,
      // Carried through (not just consumed for distanceKm) so the timeline map
      // can pin the hotel. Cache generation bumped to hb2 for this.
      latitude: hasGeo ? hLat : undefined,
      longitude: hasGeo ? hLon : undefined,
      pricePerNight: Math.max(1, Math.round(total / nights / rooms)),
      totalPrice: Math.round(total),
      currency: h.currency || "EUR",
    });
  }
  return offers.sort((a, b) => a.pricePerNight - b.pricePerNight);
}

/** An offer priced above this multiple of its OWN star tier's median is treated
 *  as corrupt provider data. 4× sits well clear of the highest LEGITIMATE ratio
 *  measured (1.85×) and far below the garbage (10.7×, 20.5×). */
export const OUTLIER_MEDIAN_MULTIPLE = 4;
/** Below this many same-star offers a median means nothing — skip the guard
 *  rather than judge a hotel against two neighbours. Mirrors the budget bands'
 *  "under 3 offers falls back to the full list" instinct. */
const OUTLIER_MIN_SAMPLE = 5;

function medianOf(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = n >> 1;
  return n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Drop offers whose price is absurd FOR THEIR OWN STAR TIER.
 *
 * Measured 2026-07-27 (Sorrento, 40 hotels): Hotelbeds returned 33,426 EUR for
 * a 7-night stay in Michelangelo's ONLY room — an "Economy double room, Annex,
 * first floor, no elevator" — and 52,000 for Europa Stabia. Both 4★. The 4★
 * median was 362/night, so those sat at 10.7× and 20.5× while the highest
 * legitimate 4★ reached just 1.85×. Proven provider-side rather than ours:
 * `hotel.minRate` and the room-level `rate.net` agreed EXACTLY, which exonerated
 * the mapper (see the two-independent-fields rule in CLAUDE.md). Its BB and RO
 * rates were also identical — free breakfast is not a real rate structure.
 *
 * SAME-STAR, never global: a genuine 5★ palace is ALLOWED to cost multiples of
 * a 4★ median; a global threshold would punish it for being expensive.
 *
 * The MEDIAN is what makes this safe: two corrupt entries among 25 barely move
 * it, so the garbage cannot raise the very bar that excludes it.
 */
export function dropPriceOutliers(offers: StayOffer[]): {
  offers: StayOffer[];
  excluded: Array<{ offer: StayOffer; median: number; ratio: number }>;
} {
  const pricesByStars = new Map<number, number[]>();
  for (const o of offers) {
    const bucket = pricesByStars.get(o.stars);
    if (bucket) bucket.push(o.pricePerNight);
    else pricesByStars.set(o.stars, [o.pricePerNight]);
  }
  const medians = new Map<number, number>();
  for (const [stars, prices] of pricesByStars) {
    if (prices.length < OUTLIER_MIN_SAMPLE) continue;
    medians.set(stars, medianOf([...prices].sort((a, b) => a - b)));
  }

  const kept: StayOffer[] = [];
  const excluded: Array<{ offer: StayOffer; median: number; ratio: number }> = [];
  for (const o of offers) {
    const m = medians.get(o.stars);
    if (m === undefined || m <= 0) {
      kept.push(o); // too small a sample to judge — never drop on a guess
      continue;
    }
    const ratio = o.pricePerNight / m;
    if (ratio > OUTLIER_MEDIAN_MULTIPLE) {
      excluded.push({ offer: o, median: m, ratio: Math.round(ratio * 10) / 10 });
    } else {
      kept.push(o);
    }
  }
  return { offers: kept, excluded };
}

/**
 * Budget bands are PRICE-first: rank terciles over the (cheapest-first)
 * fetched set. Real inventory's star categories don't track price (Milan
 * serves €42 "4 stars"), but the user's budget answer is about spend, so
 * price is the primary signal. The luxury band adds a quality guard (≥4★
 * when enough such offers exist) so an overpriced dump can't headline
 * "לפנק את עצמי". Bands under 3 offers fall back to the full list; all
 * filtering is local — never extra API calls.
 */
export function filterForBudget(offers: StayOffer[], budget?: BudgetLevel): StayOffer[] {
  if (!budget || offers.length < 4) return offers;
  const t1 = Math.ceil(offers.length / 3);
  const t2 = Math.ceil((2 * offers.length) / 3);
  let band: StayOffer[];
  if (budget === "budget") {
    band = offers.slice(0, t1);
  } else if (budget === "mid") {
    band = offers.slice(t1, t2);
  } else {
    const top = offers.slice(t2);
    const starred = top.filter((o) => o.stars >= 4);
    band = starred.length >= 3 ? starred : top;
  }
  return band.length >= 3 ? band : offers;
}

const MIN_CARDS = 5; // distance tier backfills to at least this many offers

/**
 * Median distanceKm of the set, or undefined when fewer than half the offers
 * carry a distance (no reliable signal — the mock and coord-less responses
 * pass through untouched).
 */
export function medianDistanceKm(offers: StayOffer[]): number | undefined {
  const d = offers
    .map((o) => o.distanceKm)
    .filter((x): x is number => typeof x === "number")
    .sort((a, b) => a - b);
  if (d.length === 0 || d.length < offers.length / 2) return undefined;
  return d[Math.floor((d.length - 1) / 2)];
}

/**
 * Distance tier: prefer offers at or under the SET's median distance — a
 * relative cutoff, so 5km-sprawl Tokyo and compact Florence each get their
 * own notion of "near". Offers without distanceKm count as near. When the
 * near tier is thinner than minCards, backfill nearest-first from the far
 * tier. Far offers otherwise surface only through the deal mechanism, a
 * moved search point (user named an area), or distanceFilter "any".
 */
export function selectByDistance(
  offers: StayOffer[],
  medianKm: number | undefined,
  minCards = MIN_CARDS,
): StayOffer[] {
  if (medianKm === undefined) return offers;
  const isNear = (o: StayOffer) =>
    typeof o.distanceKm !== "number" || o.distanceKm <= medianKm;
  const near = offers.filter(isNear);
  if (near.length >= minCards) return near;
  const fill = new Set(
    offers
      .filter((o) => !isNear(o))
      .sort((a, b) => a.distanceKm! - b.distanceKm!)
      .slice(0, minCards - near.length),
  );
  return offers.filter((o) => isNear(o) || fill.has(o)); // keeps price order
}

const KNOWN_BOARDS = new Set(["RO", "BB", "HB", "FB", "AI"]);
const ROOM_FEATURES: Array<[RegExp, string]> = [
  [/BALCON/i, "balcony"],
  [/SEA ?VIEW|OCEAN/i, "seaView"],
  [/TERRACE/i, "terrace"],
  [/SUITE/i, "suite"],
];
const MAX_ROOMS = 8;

/**
 * Compact per-room mapping from a hotel's availability rooms: cheapest rate
 * per board (board variants render as one inline choice on the mini-card),
 * neutral feature keys parsed from the room name, cheapest-first, capped.
 * rateKeys are deliberately dropped — rooms captured at search time are for
 * DISPLAY + selection-as-conversation; the booking round re-verifies fresh.
 */
export function mapRooms(
  rawRooms: HotelbedsRoom[],
  nights: number,
  roomsCount: number,
): Room[] {
  const rooms: Room[] = [];
  for (const r of rawRooms) {
    if (!r.name) continue;
    const byBoard = new Map<string, RoomRate>();
    for (const rate of r.rates ?? []) {
      const total = Number(rate.net);
      if (!Number.isFinite(total) || total <= 0) continue;
      const rawBoard = (rate.boardCode ?? "").trim().toUpperCase();
      const board = (KNOWN_BOARDS.has(rawBoard) ? rawBoard : "OTHER") as RoomRate["board"];
      const candidate: RoomRate = {
        board,
        ...(board === "OTHER" && rate.boardName ? { boardName: rate.boardName } : {}),
        pricePerNight: Math.max(1, Math.round(total / nights / roomsCount)),
        totalPrice: Math.round(total),
      };
      const existing = byBoard.get(board);
      if (!existing || candidate.totalPrice < existing.totalPrice) {
        byBoard.set(board, candidate);
      }
    }
    if (byBoard.size === 0) continue;
    const rates = [...byBoard.values()].sort((a, b) => a.pricePerNight - b.pricePerNight);
    rooms.push({
      code: r.code ?? r.name,
      name: r.name,
      features: ROOM_FEATURES.filter(([re]) => re.test(r.name!)).map(([, k]) => k),
      rates,
    });
  }
  return rooms
    .sort((a, b) => a.rates[0].pricePerNight - b.rates[0].pricePerNight)
    .slice(0, MAX_ROOMS);
}

type CapturedRooms = {
  checkIn: string;
  checkOut: string;
  guests: number;
  currency: string;
  capturedAt: string;
  rooms: Room[];
};

/** Rooms captured at search time, one row per hotel (last search wins). The
 *  modal and the get_hotel_details tool read these — zero extra API calls. */
async function captureRooms(
  hotels: HotelbedsHotel[],
  query: StayQuery,
): Promise<void> {
  try {
    const nights = nightsBetween(query.checkIn, query.checkOut);
    const roomsCount = Math.max(1, query.rooms ?? 1);
    const rows = hotels
      .filter((h) => h.code && (h.rooms?.length ?? 0) > 0)
      .map((h) => {
        const rooms = mapRooms(h.rooms!, nights, roomsCount);
        return rooms.length === 0
          ? null
          : {
              key: `hbrooms|${h.code}`,
              offers: {
                checkIn: query.checkIn,
                checkOut: query.checkOut,
                guests: query.guests ?? 2,
                currency: h.currency || "EUR",
                capturedAt: new Date().toISOString(),
                rooms,
              } satisfies CapturedRooms,
              created_at: new Date().toISOString(),
            };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
    if (rows.length) {
      await getSupabaseAdmin().from("stay_search_cache").upsert(rows);
    }
  } catch {
    /* best-effort — rooms are an enhancement, never break the search */
  }
}

/** Read a hotel's captured rooms (24h validity, matching the search cache). */
export async function getCapturedRooms(
  hotelCode: string,
): Promise<CapturedRooms | null> {
  try {
    const { data } = await getSupabaseAdmin()
      .from("stay_search_cache")
      .select("offers, created_at")
      .eq("key", `hbrooms|${hotelCode}`)
      .single();
    if (!data) return null;
    if (Date.now() - Date.parse(data.created_at) > CACHE_TTL_MS) return null;
    return data.offers as CapturedRooms;
  } catch {
    return null;
  }
}

/** Cache key: coordinates rounded to ~1km + stay shape. Budget level is NOT
 *  in the key — the full list is cached and bands are filtered afterwards. */
function cacheKey(query: StayQuery): string {
  return [
    // GENERATION marker ("hb2" since offers started carrying latitude/longitude
    // for the timeline map) — bumping it invalidates stale cached offers
    // without a migration. liveCallsToday() matches any generation.
    "hb2",
    query.latitude!.toFixed(2),
    query.longitude!.toFixed(2),
    query.checkIn,
    query.checkOut,
    query.guests ?? 2,
    query.rooms ?? 1,
  ].join("|");
}

// Cache + budget guard are best-effort: if Supabase (or the table) is
// unavailable, searches still work — they just hit the live API each time.

async function cacheGet(key: string): Promise<StayOffer[] | null> {
  try {
    const { data } = await getSupabaseAdmin()
      .from("stay_search_cache")
      .select("offers, created_at")
      .eq("key", key)
      .single();
    if (!data) return null;
    if (Date.now() - Date.parse(data.created_at) > CACHE_TTL_MS) return null;
    return data.offers as StayOffer[];
  } catch {
    return null;
  }
}

async function cachePut(key: string, offers: StayOffer[]): Promise<void> {
  try {
    await getSupabaseAdmin()
      .from("stay_search_cache")
      .upsert({ key, offers, created_at: new Date().toISOString() });
  } catch {
    /* best-effort */
  }
}

/** Live calls today ≈ SEARCH cache rows written since UTC midnight (each live
 *  call writes exactly one geo row "hb<generation>|" or by-codes row "hbh|"; a
 *  TTL refresh re-dates its row, still counted). The "_" matches EXACTLY one
 *  char, so this covers every geo generation (hb1, hb2, …) plus "hbh|" while
 *  per-hotel "hbrooms|" rows can never inflate the count — a generation bump
 *  must never silently disable the daily guard. */
async function liveCallsToday(): Promise<number> {
  try {
    const midnight = new Date();
    midnight.setUTCHours(0, 0, 0, 0);
    const counts = await Promise.all(
      ["hb_|%"].map(async (prefix) => {
        const { count, error } = await getSupabaseAdmin()
          .from("stay_search_cache")
          .select("key", { count: "exact", head: true })
          .like("key", prefix)
          .gte("created_at", midnight.toISOString());
        return error ? 0 : (count ?? 0);
      }),
    );
    return counts.reduce((a, b) => a + b, 0);
  } catch {
    return 0;
  }
}

/** One availability POST (search space provided by the caller: geolocation OR
 *  explicit hotel codes), mapped + cached + rooms captured. Throws on HTTP
 *  errors; the quota guard runs BEFORE this. */
/** Any quota/rate-limit-ish response headers — mirrors the attractions helper.
 *  The docs document neither the daily-quota reset nor quota headers, so we
 *  observe what is actually sent rather than trusting the 50/day assumption. */
function quotaishHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (/quota|limit|remaining|reset|retry/i.test(k)) out[k] = v;
  });
  return out;
}

async function fetchAvailability(
  searchSpace: Record<string, unknown>,
  cacheKeyStr: string,
  query: StayQuery,
): Promise<StayOffer[]> {
  const res = await fetch(`${HOTELBEDS_BASE_URL}/hotel-api/1.0/hotels`, {
    method: "POST",
    headers: hotelbedsHeaders(),
    body: JSON.stringify({
      stay: { checkIn: query.checkIn, checkOut: query.checkOut },
      occupancies: [
        {
          rooms: Math.max(1, query.rooms ?? 1),
          adults: Math.max(1, query.guests ?? 2),
          children: 0,
        },
      ],
      ...searchSpace,
    }),
    cache: "no-store",
  });
  // Rate-limit headers on EVERY live Hotel call. The Activities key reports
  // x-ratelimit-limit 5000 while our DAILY_CALL_BUDGET trips at 45 — if the
  // Hotel key reports the same, our guard may be degrading to mock far earlier
  // than Hotelbeds would refuse. Logging the raw headers is what turns that
  // into evidence: watch whether `remaining` decrements against 5000 across a
  // day, or whether live calls start failing while it still reads ~4950.
  // MEASUREMENT ONLY — the guard is unchanged until this is understood.
  await logDiag("hotel_quota_headers", {
    destination: query.destination,
    status: res.status,
    ...quotaishHeaders(res),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Hotelbeds availability failed: HTTP ${res.status} ${detail}`);
  }

  const data = (await res.json()) as HotelbedsAvailability;
  // Verified 2026-07-20 (diag run, Sofia): availability responses carry NO
  // review data — TripAdvisor scores, if anywhere, live in the Content API
  // (checked in the detail-layer round). First-party reviews are primary.
  const rawHotels = data.hotels?.hotels ?? [];
  const offers = mapHotels(rawHotels, query);
  await cachePut(cacheKeyStr, offers);
  // Option A (approved): rooms ride the search response we already paid for —
  // captured per hotel, zero extra API calls; booking re-verifies fresh.
  await captureRooms(rawHotels, query);
  return offers;
}

/** The full mapped geo result set (cache-first, quota-guarded; mock fallback
 *  when the daily budget is spent). Shared by the regular search and the
 *  hotel-by-name path. */
async function fetchGeoOffers(query: StayQuery): Promise<StayOffer[]> {
  // Wall-clock for the whole stay search. The attractions trace has carried
  // `ms` since day one and this one never did, so "how long does a stays turn
  // actually take" had no answer in SQL at all (measured 2026-12-06: 0 of 15
  // rows). Cheap, and it makes the two providers comparable.
  const t0 = Date.now();
  hotelbedsHeaders(); // throws early when keys are missing
  if (typeof query.latitude !== "number" || typeof query.longitude !== "number") {
    throw new Error(
      "Hotelbeds search needs the destination's latitude and longitude.",
    );
  }

  // INSTRUMENT THE INPUT, NOT JUST THE OUTCOME (same rule as the attractions
  // trace): `destination` is the model's LABEL, but the search is scoped by
  // lat/lon + radius + stay shape. Without those, a wrong centroid and a
  // genuinely thin market are indistinguishable in the trace.
  const base = {
    destination: query.destination,
    lat: query.latitude,
    lon: query.longitude,
    radiusKm: SEARCH_RADIUS_KM,
    checkIn: query.checkIn,
    checkOut: query.checkOut,
    guests: query.guests ?? 2,
    rooms: query.rooms ?? 1,
  };

  const key = cacheKey(query);
  const cached = await cacheGet(key);
  if (cached) {
    await logDiag("stay_search_trace", { ...base, source: "cache", count: cached.length, ms: Date.now() - t0 });
    return cached;
  }

  if ((await liveCallsToday()) >= DAILY_CALL_BUDGET) {
    await logDiag("stays_quota_fallback", { destination: query.destination });
    return mockSearchStays(query);
  }

  const offers = await fetchAvailability(
    {
      geolocation: {
        latitude: query.latitude,
        longitude: query.longitude,
        radius: SEARCH_RADIUS_KM,
        unit: "km",
      },
      filter: { maxHotels: MAX_HOTELS },
    },
    key,
    query,
  );
  // Result-count trace (mirrors attraction_search_trace): "inventory
  // exhausted"/single-hotel claims become verifiable against reality —
  // a small ski village genuinely returning 1 hotel is then provably honest.
  await logDiag("stay_search_trace", {
    ...base,
    source: offers.length > 0 ? "live:real" : "live:empty",
    count: offers.length,
    ms: Date.now() - t0,
  });
  // One row per excluded hotel, on the LIVE fetch only (cache hits re-serve the
  // same data — logging them again would inflate the rate). Watch this: if it
  // fires often on PRODUCTION keys it is no longer a data-quality guard, it is
  // a signal that the whole price presentation needs rethinking.
  for (const x of dropPriceOutliers(offers).excluded) {
    await logDiag("stay_price_outlier", {
      destination: query.destination,
      id: x.offer.id,
      name: x.offer.name.slice(0, 80),
      stars: x.offer.stars,
      pricePerNight: x.offer.pricePerNight,
      totalPrice: x.offer.totalPrice,
      currency: x.offer.currency,
      sameStarMedian: x.median,
      ratio: x.ratio,
      threshold: OUTLIER_MEDIAN_MULTIPLE,
    });
  }
  return offers;
}

export async function hotelbedsSearchStays(query: StayQuery): Promise<StayOffer[]> {
  return finalizeOffers(await fetchGeoOffers(query), query);
}

/** The cached FULL result set for a query — cache-only, never a live call
 *  (the "show more" pool must not burn quota). Null = expired/absent. */
export async function hotelbedsPeekStays(
  query: StayQuery,
): Promise<StayOffer[] | null> {
  if (typeof query.latitude !== "number" || typeof query.longitude !== "number") {
    return null;
  }
  return cacheGet(cacheKey(query));
}

/**
 * Hotel-by-name lookup: (1) free path — fuzzy-match against the (usually
 * cached) geo search result; (2) inventory path — resolve the destination's
 * permanently-cached name index, then one availability call restricted to the
 * matched codes. Honesty statuses per StayByNameResult; alternatives ride the
 * regular geo results. Worst case two quota-counted calls, both cached 24h.
 */
export async function hotelbedsFindStayByName(
  query: StayQuery,
): Promise<StayByNameResult> {
  const name = (query.hotelName ?? "").trim();
  if (!name) throw new Error("hotelName is required for a by-name lookup.");

  const finish = async (r: StayByNameResult): Promise<StayByNameResult> => {
    await logDiag("hotel_name_search", {
      name,
      status: r.status,
      matched: r.matchedName ?? null,
      destination: query.destination,
    });
    return r;
  };

  // The regular geo results double as the alternatives for every non-available
  // status — and, when the named hotel is close to the searched point, often
  // already contain it (zero extra calls).
  const geoOffers = await fetchGeoOffers(query);
  const geoMock = geoOffers.length > 0 && geoOffers.every((o) => o.id.startsWith("mock-"));
  const alternatives = () =>
    finalizeOffers(geoOffers, query).filter((o) => !o.deal).slice(0, 8);

  if (!geoMock) {
    const inGeo = matchHotelName(
      name,
      geoOffers.map((o) => ({ code: Number(o.id.slice(3)), name: o.name })),
    );
    if (inGeo.length > 0) {
      const offer = geoOffers.find((o) => o.id === `hb-${inGeo[0].code}`);
      if (offer) {
        return finish({ status: "available", matchedName: offer.name, offer, alternatives: [] });
      }
    }
  }

  // Inventory index path.
  const destCode = await getDestinationCode(query.destination);
  const index = destCode ? await getHotelNameIndex(destCode) : null;
  if (!index) {
    // Couldn't resolve the inventory — never claim the hotel isn't in it.
    return finish({ status: "lookup_failed", alternatives: alternatives() });
  }
  const matches = matchHotelName(name, index);
  if (matches.length === 0) {
    return finish({ status: "not_in_inventory", alternatives: alternatives() });
  }

  if ((await liveCallsToday()) >= DAILY_CALL_BUDGET) {
    await logDiag("stays_quota_fallback", {
      destination: query.destination,
      path: "by_name",
    });
    return finish({
      status: "lookup_failed",
      matchedName: matches[0].name,
      alternatives: alternatives(),
    });
  }

  const codes = matches.map((m) => m.code);
  const key = [
    "hbh",
    codes.join("-"),
    query.checkIn,
    query.checkOut,
    query.guests ?? 2,
    query.rooms ?? 1,
  ].join("|");
  const offers =
    (await cacheGet(key)) ??
    (await fetchAvailability({ hotels: { hotel: codes } }, key, query));

  // Prefer the best-scored match that actually returned rates.
  for (const m of matches) {
    const offer = offers.find((o) => o.id === `hb-${m.code}`);
    if (offer) {
      return finish({ status: "available", matchedName: m.name, offer, alternatives: [] });
    }
  }
  return finish({
    status: "unavailable",
    matchedName: matches[0].name,
    alternatives: alternatives(),
  });
}

/**
 * Availability recheck for hearted hotels (the junction's 🤍 flow) — called
 * ON DEMAND only, right before favorites are surfaced; never a background
 * poll. One availability-by-codes call for ALL hb- favorites (hbh| cache
 * key, 24h, quota-counted); "mock-" snapshots (quota-fallback hearts) use
 * the deterministic mock probe. checked:false on quota exhaustion — an
 * honest "couldn't verify", never a guess.
 */
export async function hotelbedsVerifyStays(
  snapshots: StayOffer[],
  stay: { checkIn: string; checkOut: string; guests?: number; rooms?: number },
): Promise<StayAvailabilityCheck> {
  const available: StayOffer[] = [];
  const unavailable: Array<{ id: string; name: string }> = [];

  // Mock-id snapshots verify by the mock convention ("closed" name probe).
  const hbSnapshots: StayOffer[] = [];
  for (const s of snapshots) {
    if (s.id.startsWith("hb-")) hbSnapshots.push(s);
    else if (s.name.toLowerCase().includes("closed")) {
      unavailable.push({ id: s.id, name: s.name });
    } else available.push(s);
  }
  if (hbSnapshots.length === 0) return { checked: true, available, unavailable };

  const codes = hbSnapshots
    .map((s) => Number(s.id.slice(3)))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  const query: StayQuery = {
    destination: "favorites-recheck",
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    guests: stay.guests,
    rooms: stay.rooms,
  };
  const key = [
    "hbh",
    codes.join("-"),
    stay.checkIn,
    stay.checkOut,
    stay.guests ?? 2,
    stay.rooms ?? 1,
  ].join("|");

  let fresh = await cacheGet(key);
  if (!fresh) {
    if ((await liveCallsToday()) >= DAILY_CALL_BUDGET) {
      await logDiag("stays_quota_fallback", { path: "check_favorites" });
      return { checked: false, available: [], unavailable: [] };
    }
    fresh = await fetchAvailability({ hotels: { hotel: codes } }, key, query);
  }
  const freshById = new Map(fresh.map((o) => [o.id, o]));
  for (const s of hbSnapshots) {
    const f = freshById.get(s.id);
    if (f) available.push(f);
    else unavailable.push({ id: s.id, name: s.name });
  }
  return { checked: true, available, unavailable };
}

const DEAL_MIN_DISCOUNT = 0.3; // v1 starting constant (approved)
const DEAL_MIN_STARS = 3;

/**
 * Worth-it deal v1: among the band offers the distance tier EXCLUDED, find
 * the one priced far below the shown same-star median — ≥3★, needs ≥2 shown
 * comparables with the exact same stars, discount ≥30%. Best discount wins;
 * one deal max. The deal is never silently shown — the route packages it
 * separately and the concierge offers it with the catch stated.
 */
export function detectDeal(
  band: StayOffer[],
  shown: StayOffer[],
): StayOffer | undefined {
  const shownIds = new Set(shown.map((o) => o.id));
  let best: StayOffer | undefined;
  let bestDiscount = 0;
  for (const c of band) {
    if (shownIds.has(c.id)) continue;
    if (c.stars < DEAL_MIN_STARS || typeof c.distanceKm !== "number") continue;
    const prices = shown
      .filter((o) => o.stars === c.stars)
      .map((o) => o.pricePerNight)
      .sort((a, b) => a - b);
    if (prices.length < 2) continue;
    const median = prices[Math.floor((prices.length - 1) / 2)];
    const discount = 1 - c.pricePerNight / median;
    if (discount >= DEAL_MIN_DISCOUNT && discount > bestDiscount) {
      bestDiscount = discount;
      best = {
        ...c,
        deal: {
          discountPct: Math.round(discount * 100),
          comparableMedian: median,
        },
      };
    }
  }
  return best;
}

/**
 * Shared tail of both search paths: budget band → distance tier (skipped on
 * distanceFilter "any") → card cap → deal detection (appended, marked with
 * .deal; the route splits it out so cards never include it silently).
 */
function finalizeOffers(all: StayOffer[], query: StayQuery): StayOffer[] {
  // FIRST: corrupt provider prices out, before anything derives statistics from
  // them. A 20×-median offer skews the budget terciles AND the same-star deal
  // median, so leaving it in would corrupt every other card's banding too.
  // The diag rows are emitted in fetchGeoOffers, where the live fetch happens.
  const clean = dropPriceOutliers(all).offers;
  const band = filterForBudget(clean, query.budgetLevel);
  if (query.distanceFilter === "any") return band.slice(0, 8);
  const shown = selectByDistance(band, medianDistanceKm(clean)).slice(0, 8);
  const deal = detectDeal(band, shown);
  return deal ? [...shown, deal] : shown;
}
