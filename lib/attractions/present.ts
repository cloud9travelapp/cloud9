import type { AttractionOffer, PriceLevel } from "./types";

// Route-level PRESENTATION helpers for attraction results (card order, price
// banding, the show-more batch). These shape the tool result the model copies
// verbatim — they never touch the provider layer. Pure + unit-tested. Mirrors
// lib/stays/present.ts (kept self-contained: no provider-file import, since the
// mock is the only provider this round).

export type AttractionSort = "price" | "distance" | "duration";

/** Card order for the tool result (the model copies offers verbatim, so the
 *  tool result's order IS the card order). */
export function sortOffersBy(
  offers: AttractionOffer[],
  sortBy: AttractionSort,
): AttractionOffer[] {
  const s = [...offers];
  if (sortBy === "price") {
    return s.sort(
      (a, b) =>
        (a.fromPrice ?? Number.POSITIVE_INFINITY) -
        (b.fromPrice ?? Number.POSITIVE_INFINITY),
    );
  }
  if (sortBy === "duration") {
    return s.sort(
      (a, b) =>
        (a.durationMinutes ?? Number.POSITIVE_INFINITY) -
        (b.durationMinutes ?? Number.POSITIVE_INFINITY),
    );
  }
  return s.sort(
    (a, b) =>
      (a.distanceKm ?? Number.POSITIVE_INFINITY) -
      (b.distanceKm ?? Number.POSITIVE_INFINITY),
  );
}

/**
 * Price-tercile band over the from-price (cheapest-first): budget = lowest
 * third, premium = top third, mid = the middle. Bands with fewer than 3 offers
 * fall back to the full list (never show an empty band). Mirrors the stays
 * budget terciles minus the star guard (attractions have no star rating).
 */
export function filterForPriceLevel(
  offers: AttractionOffer[],
  level?: PriceLevel,
): AttractionOffer[] {
  if (!level) return offers;
  // Terciles are computed over the PRICED subset; price-less offers can't be
  // banded so they ride along after the band (shown honestly, never dropped).
  const priced = offers.filter((o) => typeof o.fromPrice === "number");
  const unpriced = offers.filter((o) => typeof o.fromPrice !== "number");
  if (priced.length < 3) return offers;
  const sorted = [...priced].sort((a, b) => a.fromPrice! - b.fromPrice!);
  const third = Math.ceil(sorted.length / 3);
  let band: AttractionOffer[];
  if (level === "budget") band = sorted.slice(0, third);
  else if (level === "premium") band = sorted.slice(-third);
  else {
    const mid = sorted.slice(third, sorted.length - third);
    band = mid.length > 0 ? mid : sorted;
  }
  return [...band, ...unpriced];
}

/**
 * The "show more" batch: the next offers from the SAME criteria, drawn from the
 * cached full result set — price band → optional sortBy → minus everything
 * already shown → the next `batch`. Empty offers = honestly exhausted. Mirrors
 * nextStayBatch (no distance tier: that shapes only the first presentation).
 */
export function nextAttractionBatch(
  pool: AttractionOffer[],
  opts: {
    priceLevel?: PriceLevel;
    sortBy?: AttractionSort;
    excludeIds: string[];
    batch?: number;
  },
): { offers: AttractionOffer[]; remaining: number } {
  const batch = opts.batch ?? 5;
  let candidates = filterForPriceLevel(pool, opts.priceLevel);
  if (opts.sortBy) candidates = sortOffersBy(candidates, opts.sortBy);
  const seen = new Set(opts.excludeIds);
  const fresh = candidates.filter((o) => !seen.has(o.id));
  return {
    offers: fresh.slice(0, batch),
    remaining: Math.max(0, fresh.length - batch),
  };
}

/**
 * The tool-result shape for a "show me more" round.
 *
 * `remaining` is ALWAYS present on a served batch — including when it is 0.
 * Measured 2026-12-06: the first live round of this feature served three
 * batches and left 8 offers unserved, yet the concierge still announced that
 * inventory was exhausted. It had no way to know: the tool returned offers and
 * nothing else, so "is that everything?" was a guess that happened to sound
 * graceful. A number it cannot misread is the fix; the prompt may claim
 * exhaustion only when this says 0.
 */
export function moreAttractionResult(batch: {
  offers: AttractionOffer[];
  remaining: number;
}):
  | { exhausted: true }
  | { exhausted: false; mock: boolean; offers: AttractionOffer[]; remaining: number } {
  if (batch.offers.length === 0) return { exhausted: true };
  return {
    exhausted: false,
    mock: batch.offers.every((o) => o.id.startsWith("mock-")),
    offers: batch.offers,
    // Note the case that matters most: a FULL batch with remaining 0 — the
    // last offers served. The next "more" is the one that truthfully exhausts.
    remaining: batch.remaining,
  };
}

// ── Tabs ────────────────────────────────────────────────────────────────
// Lives HERE, not in the component, because the server and the client must
// agree on which tab opens: the concierge's best-fit pick has to name an offer
// the traveller can actually see, and two copies of this rule would drift.

export type AttractionTabKey = "regular" | "private";
export type TabCounts = Record<AttractionTabKey, number>;

/** Which tabs render, and which opens first.
 *  A tab with zero offers is not rendered; one category means no tabs at all.
 *  Default: the first tab with at least 3 offers, else the fullest — so
 *  Florence (1 regular, 19 private) cannot open on a lone Hard Rock Cafe. */
export function tabPlan(
  counts: TabCounts,
  opts?: {
    /** The traveller asked for a private or luxury experience. Intent beats
     *  arithmetic: counts alone opened Attractions & tickets (6) over Private
     *  tours (32) for someone who had just asked for a private guide, and the
     *  "pick from the open tab" rule then forced a 48 EUR group ticket on
     *  them (live, Barcelona 2026-12-06). */
    preferPrivate?: boolean;
  },
): { keys: AttractionTabKey[]; active: AttractionTabKey } {
  const keys = (["regular", "private"] as const).filter((k) => counts[k] > 0);
  if (keys.length === 0) return { keys: [], active: "regular" };
  if (opts?.preferPrivate && counts.private > 0) {
    return { keys: [...keys], active: "private" };
  }
  const firstSubstantial = keys.find((k) => counts[k] >= 3);
  const fullest = [...keys].sort((a, b) => counts[b] - counts[a])[0];
  return { keys: [...keys], active: firstSubstantial ?? fullest };
}

/** Why the opening tab is what it is. The concierge needs the REASON, not
 *  just the tab: "most of what I have here is private tours" is honest in an
 *  all-private city and nonsense to someone who just asked for a private
 *  guide. */
export type TabOpenedBy = "inventory" | "request";

/** What the model is told about the tabs: the counts, which one the traveller
 *  will be looking at, and why. Without `opens` the concierge recommended an
 *  offer sitting in the tab that was closed (live, Barcelona 2026-12-06). */
export function tabsInfo(
  counts: TabCounts,
  opts?: { preferPrivate?: boolean },
): TabCounts & { opens: AttractionTabKey; openedBy: TabOpenedBy } {
  const opens = tabPlan(counts, opts).active;
  return {
    ...counts,
    opens,
    openedBy: opts?.preferPrivate && opens === "private" ? "request" : "inventory",
  };
}

/**
 * How many cards the active tab is missing.
 *
 * The 8-card cap is POSITIONAL over the whole sorted pool, so a tab can
 * advertise 5 and render 2 — the other 3 sat past the cut (live 2026-12-06).
 * The stack tops the active tab up from the cached pool, which costs no
 * provider call and no model tokens; this decides how many to ask for, and is
 * a pure function so the rule is tested rather than buried in an effect.
 */
export function tabFillNeed(opts: { visible: number; pool: number; cap?: number }): number {
  const cap = opts.cap ?? 8;
  return Math.max(0, Math.min(opts.pool, cap) - opts.visible);
}
