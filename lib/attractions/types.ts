// Provider-agnostic attractions ("things to do") types — the only shapes the
// rest of the app knows. Any real provider (Hotelbeds Activities, Viator, …)
// maps its response to these. Category is a NEUTRAL KEY localized in the UI
// (mirrors the stays amenity/type pattern). Mirrors lib/stays/types.ts so the
// agent slots into the same route/card/favorites machinery.

export type AttractionCategory =
  | "tours"
  | "museums"
  | "outdoors"
  | "food"
  | "nightlife"
  | "family"
  | "water"
  | "culture"
  | "adventure"
  | "wellness";

export type PriceLevel = "budget" | "mid" | "premium";

export type AttractionQuery = {
  destination: string; // city / area name, e.g. "Rome"
  from: string; // "YYYY-MM-DD" — activity window start (usually the trip dates)
  to: string; // "YYYY-MM-DD"
  latitude?: number; // destination center (real providers search by geo)
  longitude?: number;
  category?: AttractionCategory; // optional single-category filter
  priceLevel?: PriceLevel; // default "mid"
  keyword?: string; // optional free-text ("cooking class", "sunset")
};

export type AttractionOffer = {
  id: string; // "hb-<code>" (hotelbeds) | "mock-<seed>-<i>" (mock)
  name: string;
  /** Our neutral bucket — INTERNAL ONLY (sort chips, mock seeds, filtering).
   *  Never displayed: when inference has nothing to go on it falls back to
   *  "tours", and a guessed label shown as fact is what we keep getting burned
   *  by. The card renders `categoryLabel` instead. */
  category: AttractionCategory;
  /** The PROVIDER'S OWN classification (Hotelbeds `content.segmentation`), or
   *  the mock's authoritative seed. Display-when-present: absent means the
   *  provider told us nothing, and the card then shows no category line at all
   *  rather than inventing one. More specific than our nine buckets
   *  ("Walking tours" beats "tours") and it is a fact rather than a guess. */
  categoryLabel?: string;
  area?: string; // neighbourhood / location proper noun
  durationMinutes?: number; // for the "duration" sort + card display
  /** Per-ADULT "from" price. ABSENT when the provider carries no positive
   *  price — the card then honestly shows no price line (never "0").
   *  Per ADULT specifically: provider bands are per pax TYPE, and picking the
   *  cheapest of them showed child fares as the traveller's price (measured
   *  2026-12-03: 6 of 13 Paris activities under-quoted, worst by €52.96). */
  fromPrice?: number;
  /** TRUE when the provider's own words mark this a PRIVATE/exclusive service
   *  — its name, one of its modality names, or its description. Private tours
   *  leave the default card stack and live behind their own chip, because a
   *  €278-per-adult private Duomo visit beside a €7 cruise reads as broken
   *  even though both prices are correct. Absent/false = regular.
   *  Set by `lib/attractions/classify.ts`; see there for what was measured. */
  private?: boolean;
  /** MIXED product: private is one bookable option among several, so the card
   *  stays in Attractions & tickets at its non-private price and shows an
   *  "also available as a private tour" tag with this from-price. Never set
   *  together with `private`, and the product is counted once. */
  alsoPrivateFrom?: number;
  /** The provider's own RETAIL ("box office") price for the same adult band,
   *  beside our net `fromPrice`. CAPTURED ONLY — nothing displays it, and the
   *  pricing round (markup over net vs. a real consumer anchor) decides what
   *  it is for. Absent on cached offers written before 2026-12-03 and on
   *  providers that carry no retail price. */
  boxOfficePrice?: number;
  currency: string;
  distanceKm?: number; // straight-line km from the searched point
  /** The activity's own coordinates, when the provider supplies them — what
   *  the timeline map pins. Absent for coord-less providers and older cached
   *  offers (see the hba5 cache generation). */
  latitude?: number;
  longitude?: number;
  /** 0–5. DISPLAY-WHEN-PRESENT ONLY — Hotelbeds Activities does not document a
   *  review field (same as the Hotels finding), so nothing may ever depend on
   *  this; the mock deliberately omits it. */
  rating?: number;
  summary?: string; // one-line blurb
};

/** One bookable variant of an activity — its "room". Rates keep their
 *  semantics SEPARATE and labeled: perPerson is a per-traveler price,
 *  groupTotal is a whole-booking price (private groups). Never mixed. */
export type AttractionModality = {
  name: string;
  perPerson?: number;
  groupTotal?: number;
  durationMinutes?: number;
};

// ── Detail layer (modal + get_attraction_details tool) ───────────────────
// Content (images/description/what's-included) comes lazily from the provider's
// content path, permanently cached — exactly like the stays detail layer.

export type AttractionDetail = {
  mock: boolean;
  provider: string; // "hotelbeds" | "mock"
  code: string;
  name?: string;
  category?: AttractionCategory;
  area?: string;
  durationMinutes?: number;
  fromPrice?: number;
  currency?: string;
  description?: string;
  images: string[]; // absolute URLs, gallery order
  included?: string[]; // "what's included" bullets (neutral display strings)
  highlights?: string[]; // short experience highlights (display-when-present)
  /** The activity's bookable variants ("rooms") — captured from the search
   *  response (option A, zero extra calls); null/absent = none captured. */
  modalities?: AttractionModality[] | null;
  rating?: number; // display-when-present (see AttractionOffer.rating)
  /** True when the Content API call FAILED (e.g. eval-tier 403 quota) — the
   *  modal shows an honest "couldn't load photos & details" note. */
  contentUnavailable?: boolean;
};
