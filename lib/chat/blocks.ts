// Delimiter-block parsing for assistant messages, extracted from the chat
// client so the unit tests exercise the REAL code. Assistant messages may
// carry ONE trailing special block (<<OPTIONS>>, <<FLIGHTS>>, <<STAYS>>,
// <<DATES>> … <<END>>).
//
// For DISPLAY we strip everything from the first "<<" onward — bulletproof
// against a complete marker, a partial marker still streaming in (e.g.
// "<<FLIGH"), or a slightly-malformed one, so raw block content is NEVER shown.
// For PARSING we match markers tolerantly (case- and inner-whitespace-
// insensitive), so cards still render even if the model formats a marker oddly.

import type {
  AttractionOfferView,
  AttractionsPayload,
  AttractionSortMode,
  DatesPayload,
  FlightOfferView,
  FlightsPayload,
  Lang,
  StayOfferView,
  StaySortMode,
  StaysPayload,
} from "@/components/chat/message-parts";

/**
 * Client-side stays re-sort (the chips above the card stack). Pure — never
 * mutates. "fit" = delivered order (server smart sort) with the recommended
 * card floated to the top; distance sorts by km (mock offers have only
 * walking minutes, used as the tie-break so mock stacks still respond).
 */
export function sortStayOffers(
  offers: StayOfferView[],
  mode: StaySortMode,
  recommendedId?: string,
): StayOfferView[] {
  const s = [...offers];
  switch (mode) {
    case "priceAsc":
      return s.sort((a, b) => a.pricePerNight - b.pricePerNight);
    case "priceDesc":
      return s.sort((a, b) => b.pricePerNight - a.pricePerNight);
    case "distance":
      return s.sort(
        (a, b) =>
          (a.distanceKm ?? Number.POSITIVE_INFINITY) -
            (b.distanceKm ?? Number.POSITIVE_INFINITY) ||
          (a.distanceMinutes ?? Number.POSITIVE_INFINITY) -
            (b.distanceMinutes ?? Number.POSITIVE_INFINITY),
      );
    case "fit":
    default:
      if (!recommendedId) return s;
      return [
        ...s.filter((o) => o.id === recommendedId),
        ...s.filter((o) => o.id !== recommendedId),
      ];
  }
}

/**
 * Client-side attractions re-sort (chips above the stack). Pure. "fit" = the
 * delivered order with the recommended card floated to the top; "distance"
 * sorts by km from the searched point. Mirrors sortStayOffers.
 */
export function sortAttractionOffers(
  offers: AttractionOfferView[],
  mode: AttractionSortMode,
  recommendedId?: string,
): AttractionOfferView[] {
  const s = [...offers];
  // Price-less offers sort last in BOTH price directions (no price ≠ cheap).
  const price = (o: AttractionOfferView, missing: number) =>
    typeof o.fromPrice === "number" ? o.fromPrice : missing;
  switch (mode) {
    case "priceAsc":
      return s.sort(
        (a, b) => price(a, Number.POSITIVE_INFINITY) - price(b, Number.POSITIVE_INFINITY),
      );
    case "priceDesc":
      return s.sort(
        (a, b) => price(b, Number.NEGATIVE_INFINITY) - price(a, Number.NEGATIVE_INFINITY),
      );
    case "distance":
      return s.sort(
        (a, b) =>
          (a.distanceKm ?? Number.POSITIVE_INFINITY) -
          (b.distanceKm ?? Number.POSITIVE_INFINITY),
      );
    case "fit":
    default:
      if (!recommendedId) return s;
      return [
        ...s.filter((o) => o.id === recommendedId),
        ...s.filter((o) => o.id !== recommendedId),
      ];
  }
}

/**
 * Deterministic guard for the "space after sentence punctuation" writing rule
 * (a live-session regression showed it slipping in English: "ceiling.Only").
 * Conservative on purpose: fixes only letter+punctuation immediately followed
 * by an uppercase Latin or any Hebrew letter — decimals ("4.5"), domains
 * ("cloud9app.io"), acronyms ("U.S.A.") and ellipses stay untouched.
 */
export function fixSentenceSpacing(text: string): string {
  return text.replace(/([a-zא-ת])([.!?])(?=[A-ZА-Яא-ת])/g, "$1$2 ");
}

/**
 * The in-stream server-error marker: the chat route emits `<<ERROR>>` when
 * the stream loop fails (model API error, unexpected throw between hops).
 * The client converts it into the branded, localized error bubble + retry —
 * the SAME surface as a network failure, so there is exactly one error UX.
 */
export function hasErrorMarker(content: string): boolean {
  return /<<\s*ERROR\s*>>/i.test(content);
}

/**
 * Strip stray HTML/markdown tags the model sometimes emits (a live session
 * leaked "...אציע?<br>"). Removes only HTML-ish tags — "</?letter...>" — so a
 * bare "a < b" or a math "<" in prose is left alone. A bulletproof net on top
 * of the prompt's no-tags rule.
 */
export function stripHtmlTags(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, "\n") // a <br> is a line break, not a deletion
    // real HTML tags only: <tag>, </tag>, <tag …attrs>, <tag/> — the tag name
    // must be followed by whitespace, "/>", or ">", so "a < b" and "<a@b.com>"
    // are left alone.
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^>]*)?\/?>/g, "");
}

export function displayText(content: string): string {
  const i = content.indexOf("<<");
  return fixSentenceSpacing(
    stripHtmlTags(i === -1 ? content : content.slice(0, i)).trimEnd(),
  );
}

export function blockRaw(content: string, tag: string): string | null {
  const open = new RegExp(`<<\\s*${tag}\\s*>>`, "i").exec(content);
  if (!open) return null;
  const rest = content.slice(open.index + open[0].length);
  const end = /<<\s*END\s*>>/i.exec(rest);
  if (!end) return null;
  return rest.slice(0, end.index).trim();
}

/**
 * Split an assistant message into its display text and any quick-reply options.
 * Options are returned only when a complete, valid block parses; any failure
 * degrades to plain text. The display text never contains raw block markup.
 */
export function splitOptions(content: string): {
  text: string;
  options: string[] | null;
} {
  const text = displayText(content);
  const raw = blockRaw(content, "OPTIONS");
  if (raw === null) return { text, options: null };
  try {
    const parsed = JSON.parse(raw) as { options?: unknown };
    if (!Array.isArray(parsed.options)) return { text, options: null };
    const options = parsed.options
      .filter((o): o is string => typeof o === "string" && o.trim().length > 0)
      .slice(0, 4);
    return { text, options: options.length ? options : null };
  } catch {
    return { text, options: null };
  }
}

/**
 * Mirror of splitOptions for the <<FLIGHTS>> block. Accepts `{ lang, mock,
 * offers }` or a bare offers array. `lang` defaults to "en" unless exactly "he".
 * Any failure degrades to plain text; the display text never shows raw markup.
 */
export function splitFlights(content: string): {
  text: string;
  flights: FlightsPayload | null;
} {
  const text = displayText(content);
  const raw = blockRaw(content, "FLIGHTS");
  if (raw === null) return { text, flights: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    let mock = true;
    let lang: Lang = "en";
    let offersRaw: unknown;
    if (Array.isArray(parsed)) {
      offersRaw = parsed;
    } else if (parsed && typeof parsed === "object") {
      const obj = parsed as { mock?: unknown; lang?: unknown; offers?: unknown };
      offersRaw = obj.offers;
      mock = obj.mock !== false; // label unless explicitly false
      lang = obj.lang === "he" ? "he" : "en"; // default en unless exactly "he"
    }
    if (!Array.isArray(offersRaw)) return { text, flights: null };
    const offers = offersRaw.filter((o): o is FlightOfferView => {
      const x = o as Partial<FlightOfferView>;
      return (
        !!x &&
        typeof x.airlineName === "string" &&
        Array.isArray(x.segments) &&
        x.segments.length > 0 &&
        typeof x.price === "number"
      );
    });
    if (!offers.length) return { text, flights: null };
    return { text, flights: { mock, lang, offers: offers.slice(0, 8) } };
  } catch {
    return { text, flights: null };
  }
}

/** An ISO calendar date the model claims — accepted only if it's well-formed
 *  AND real (2026-02-31 is neither). Anything else is dropped, never coerced:
 *  a wrong date would silently place a hotel on the wrong nights. */
function isoDate(v: unknown): string | undefined {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
    ? v
    : undefined;
}

/**
 * Mirror of splitFlights for the <<STAYS>> block. `lang` defaults to "en" unless
 * exactly "he". Any failure degrades to plain text; the display text never shows
 * raw markup.
 */
export function splitStays(content: string): {
  text: string;
  stays: StaysPayload | null;
} {
  const text = displayText(content);
  const raw = blockRaw(content, "STAYS");
  if (raw === null) return { text, stays: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    let mock = true;
    let lang: Lang = "en";
    let offersRaw: unknown;
    let recommendedRaw: unknown;
    let checkIn: string | undefined;
    let checkOut: string | undefined;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as {
        mock?: unknown;
        lang?: unknown;
        offers?: unknown;
        recommendedId?: unknown;
        checkIn?: unknown;
        checkOut?: unknown;
      };
      offersRaw = obj.offers;
      mock = obj.mock !== false; // label unless explicitly false
      lang = obj.lang === "he" ? "he" : "en"; // default en unless exactly "he"
      recommendedRaw = obj.recommendedId;
      // Optional and validated: a malformed date is dropped rather than
      // trusted, and blocks written before these existed simply have none.
      checkIn = isoDate(obj.checkIn);
      checkOut = isoDate(obj.checkOut);
    } else if (Array.isArray(parsed)) {
      offersRaw = parsed;
    }
    if (!Array.isArray(offersRaw)) return { text, stays: null };
    const offers = offersRaw.filter((o): o is StayOfferView => {
      const x = o as Partial<StayOfferView>;
      return (
        !!x &&
        typeof x.name === "string" &&
        typeof x.type === "string" &&
        typeof x.pricePerNight === "number"
      );
    });
    if (!offers.length) return { text, stays: null };
    const shown = offers.slice(0, 8);
    // A recommendation only counts when it names a SHOWN offer — anything
    // else (typo, dropped offer) degrades to no badge, never a wrong badge.
    const recommendedId =
      typeof recommendedRaw === "string" &&
      shown.some((o) => o.id === recommendedRaw)
        ? recommendedRaw
        : undefined;
    return {
      text,
      stays: {
        mock,
        lang,
        offers: shown,
        ...(recommendedId ? { recommendedId } : {}),
        ...(checkIn ? { checkIn } : {}),
        ...(checkOut ? { checkOut } : {}),
      },
    };
  } catch {
    return { text, stays: null };
  }
}

/**
 * Mirror of splitStays for the <<ATTRACTIONS>> block. `lang` defaults to "en"
 * unless exactly "he". Any failure degrades to plain text; the display text
 * never shows raw markup. A `recommendedId` counts only when it names a SHOWN
 * offer (never a wrong badge).
 */
export function splitAttractions(content: string): {
  text: string;
  attractions: AttractionsPayload | null;
} {
  const text = displayText(content);
  const raw = blockRaw(content, "ATTRACTIONS");
  if (raw === null) return { text, attractions: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    let mock = true;
    let lang: Lang = "en";
    let offersRaw: unknown;
    let recommendedRaw: unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as {
        mock?: unknown;
        lang?: unknown;
        offers?: unknown;
        recommendedId?: unknown;
      };
      offersRaw = obj.offers;
      mock = obj.mock !== false; // label unless explicitly false
      lang = obj.lang === "he" ? "he" : "en"; // default en unless exactly "he"
      recommendedRaw = obj.recommendedId;
    } else if (Array.isArray(parsed)) {
      offersRaw = parsed;
    }
    if (!Array.isArray(offersRaw)) return { text, attractions: null };
    const offers = offersRaw.filter((o): o is AttractionOfferView => {
      const x = o as Partial<AttractionOfferView>;
      return (
        !!x &&
        typeof x.name === "string" &&
        typeof x.category === "string" &&
        // fromPrice is optional (an honest price-less offer) but never junk
        (x.fromPrice === undefined || typeof x.fromPrice === "number")
      );
    });
    if (!offers.length) return { text, attractions: null };
    const shown = offers.slice(0, 8);
    // A recommendation counts only when it names a SHOWN offer, and — enforced
    // HERE rather than left to prompt wording — never when that offer is
    // private while the traveller is looking at the REGULAR tab: a badge on a
    // card they cannot see is worse than no badge.
    //
    // Whether private is allowed comes from the SERVER's own note on this same
    // message (the <<MORE>> block's `opens`), never from anything the model
    // asserts. Milan is all-private and Barcelona-after-a-private-request
    // opens private, and in both the badge belongs on the private card.
    const opens = splitMore(content)?.opens;
    const named =
      typeof recommendedRaw === "string"
        ? shown.find((o) => o.id === recommendedRaw)
        : undefined;
    const recommendedId =
      named && (!named.private || opens === "private") ? named.id : undefined;
    return {
      text,
      attractions: { mock, lang, offers: shown, ...(recommendedId ? { recommendedId } : {}) },
    };
  } catch {
    return { text, attractions: null };
  }
}

/**
 * Mirror of splitOptions for the <<DATES>> block. Any valid JSON object yields
 * a calendar (mode defaults to "range", lang to "en"; DateCalendar itself
 * clamps min/max to the future). Any failure degrades to plain text.
 */
export function splitDates(content: string): {
  text: string;
  dates: DatesPayload | null;
} {
  const text = displayText(content);
  const raw = blockRaw(content, "DATES");
  if (raw === null) return { text, dates: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { text, dates: null };
    }
    const obj = parsed as { lang?: unknown; mode?: unknown; min?: unknown; max?: unknown };
    return {
      text,
      dates: {
        lang: obj.lang === "he" ? "he" : "en", // default en unless exactly "he"
        mode: obj.mode === "single" ? "single" : "range",
        min: typeof obj.min === "string" ? obj.min : undefined,
        max: typeof obj.max === "string" ? obj.max : undefined,
      },
    };
  } catch {
    return { text, dates: null };
  }
}

/**
 * The server-authored <<MORE>> block: the chat route appends it after a
 * stays search that hit the card cap — the "show more" ticket back into the
 * cached result pool. Coexists WITH the STAYS block (it is not part of the
 * one-block-per-message model contract; the model never writes it), so it is
 * parsed separately from parseAssistantMessage.
 */
/** Pool-wide counts per tab, carried on the server-authored MORE ticket so the
 *  tab labels survive a reload — returning to a saved trip is the main way the
 *  app is used, and counting only what is on screen made Barcelona's
 *  "Private tours (30)" vanish on refresh. Absent on tickets written before
 *  this shipped, and absent when there is no ticket at all; in the latter case
 *  the shown offers ARE the pool, so counting them is exact, not a fallback. */
export type MoreTiers = { regular: number; private: number };

/** The server-authored note that rides an offer stack: the show-more ticket
 *  when there IS more, the pool-wide tab counts, and WHICH TAB OPENS.
 *
 *  `key` is optional because the block is no longer only a ticket. Milan
 *  returns three offers and has no next batch, so a key-only block would have
 *  carried nothing — and the client would have had to re-derive the opening
 *  tab from counts, which is exactly the disagreement this block exists to
 *  prevent once intent ("I want a private guide") can override the counts. */
export type MoreNote = {
  key?: string;
  tiers?: MoreTiers;
  opens?: "regular" | "private";
  openedBy?: "inventory" | "request";
};

export function splitMore(content: string): MoreNote | null {
  const raw = blockRaw(content, "MORE");
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as {
      key?: unknown;
      tiers?: unknown;
      opens?: unknown;
      openedBy?: unknown;
    };
    const t = parsed.tiers as Partial<MoreTiers> | undefined;
    const tiers =
      t && typeof t.regular === "number" && typeof t.private === "number"
        ? { regular: t.regular, private: t.private }
        : undefined;
    const opens =
      parsed.opens === "regular" || parsed.opens === "private" ? parsed.opens : undefined;
    const openedBy =
      parsed.openedBy === "inventory" || parsed.openedBy === "request"
        ? parsed.openedBy
        : undefined;
    const key = typeof parsed.key === "string" && parsed.key ? parsed.key : undefined;
    // Nothing useful in it at all → treat as absent, as before.
    if (!key && !tiers && !opens) return null;
    return {
      ...(key ? { key } : {}),
      ...(tiers ? { tiers } : {}),
      ...(opens ? { opens } : {}),
      ...(openedBy ? { openedBy } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Strip <<MORE>> blocks from a message. The ticket IS persisted (so the
 * "show more" button survives navigation and reloads) but the MODEL must
 * never see it in its history — a machine key in its own prior message
 * invites imitation. The chat route applies this at the history seam.
 */
export function stripMoreBlock(content: string): string {
  return content.replace(/\n?<<\s*MORE\s*>>[\s\S]*?<<\s*END\s*>>/gi, "").trimEnd();
}

/**
 * Every stay-offer id ever shown in this conversation (union across all
 * STAYS blocks) — the "show more" exclusion seed, so a replacement batch can
 * never re-serve a hotel from ANY earlier stack, not just the current one.
 */
export function collectShownStayIds(contents: string[]): string[] {
  const ids = new Set<string>();
  for (const c of contents) {
    const { stays } = splitStays(c);
    if (stays) for (const o of stays.offers) ids.add(o.id);
  }
  return [...ids];
}

/** Every attraction id ever shown in this conversation (union across all
 *  ATTRACTIONS blocks) — the show-more exclusion seed. Mirrors
 *  collectShownStayIds. */
/** Did this conversation's most recent attractions stack open on PRIVATE
 *  because the traveller ASKED for it? Read from the server's own earlier
 *  notes, never from the prose — so intent survives a later "show me more"
 *  or a re-sort even if the model forgets to repeat the flag. It is cleared
 *  the moment a later search says otherwise (openedBy "inventory"). */
export function lastAttractionIntentWasPrivate(contents: string[]): boolean {
  let last: "inventory" | "request" | undefined;
  for (const c of contents) {
    const openedBy = splitMore(c)?.openedBy;
    if (openedBy) last = openedBy;
  }
  return last === "request";
}

export function collectShownAttractionIds(contents: string[]): string[] {
  const ids = new Set<string>();
  for (const c of contents) {
    const { attractions } = splitAttractions(c);
    if (attractions) for (const o of attractions.offers) ids.add(o.id);
  }
  return [...ids];
}

export type ParsedAssistantMessage = {
  text: string;
  flights: FlightsPayload | null;
  stays: StaysPayload | null;
  attractions: AttractionsPayload | null;
  options: string[] | null;
  dates: DatesPayload | null;
};

/**
 * The mutually-exclusive block decision (one block per message). CARDS WIN
 * TIES: offers are checked before options, so if a message ever carries both
 * an offers block and an OPTIONS block, the cards render and the pills are
 * dropped — never the reverse.
 */
export function parseAssistantMessage(content: string): ParsedAssistantMessage {
  const base = { flights: null, stays: null, attractions: null, options: null, dates: null };
  const fl = splitFlights(content);
  if (fl.flights) return { ...base, text: fl.text, flights: fl.flights };
  const st = splitStays(content);
  if (st.stays) return { ...base, text: st.text, stays: st.stays };
  const at = splitAttractions(content);
  if (at.attractions) return { ...base, text: at.text, attractions: at.attractions };
  const opt = splitOptions(content);
  if (opt.options) return { ...base, text: opt.text, options: opt.options };
  const dt = splitDates(content);
  return { ...base, text: dt.text, dates: dt.dates };
}
