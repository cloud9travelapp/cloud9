import { describe, it, expect } from "vitest";
import {
  classifyAttraction,
  isPrivateAttraction,
  tierCounts,
} from "@/lib/attractions/classify";

/** The signal alone — the shape most of these cases care about. */
const privateSignalFor = (i: Parameters<typeof classifyAttraction>[0]) =>
  classifyAttraction(i).signal;

/**
 * Fixtures are the REAL product names from the live Paris / Berlin / Milan
 * searches of 2026-12-03 (45 distinct products across 56 cached offers),
 * pulled verbatim from attraction_search_cache rather than retyped. The
 * expected classification is what was MEASURED, so loosening the rule later
 * fails here instead of in front of a traveller.
 */

// Name says private — 15 distinct products.
const PRIVATE_BY_NAME = [
  "Berlin Christmas Market Private Walking Tour",
  "Berlin Highlights - Private Full-Day Tour",
  "Berlin Private Walking Tour",
  "Best of Berlin - Private Half Day Walking Tour",
  "Best of Milan: Walking Tour with Duomo and the Rooftop - Half-Day Private Tour",
  "Discover Charlottenburg Palace and Gardens - Private Tour",
  "Discover Paris - Private Walking Tour",
  "Explore Bohemian Montmartre - Half-Day Private Walking Tour",
  "German Beer Tasting Tour in Berlin Old Town - Private Tour",
  "Louvre Museum and the Egyptian Collection - Private Tour",
  "Paris Je T'aime Highlights - Half-Day Private Walking Tour",
  "Potsdam Private Walking Tour",
  "The Musée d'Orsay Highlights: Half-Day Private Tour",
  "Traditional German Food and Berlin Old Town - Private Tour",
  "Versailles Palace and Gardens - Private Tour",
];

// Name says nothing private — 30 distinct products. Several ARE private
// (caught by modality or description below); the point here is that the NAME
// signal alone must not claim them.
const NOT_PRIVATE_BY_NAME = [
  "Aquarium de Paris - Ticket",
  "Bateaux Mouches - Sightseeing Cruises Across the Capital",
  "Bateaux Mouches - The Sparkling Cruise",
  "Bateaux Parisiens – Paris Essentiel Early Dinner Cruise",
  "Berlin WelcomeCard - Save up to 50%",
  "Berlin Wine Tasting and Winery Tour with a Wine Expert",
  "Boat Cruise and Berlin’s Old Town Guided Tour - Skip the line Ticket",
  "Bustronome - Gastronomic Lunch Experience",
  "Bustronome Gastronomic Dinner Experience - Under the stars",
  "Discover Berlin",
  "Discover Leipzig the City of Art and Music from Berlin",
  "Excursion to Potsdam - In Spanish",
  "FALLING | IN LOVE Grand Show at Friedrichstadt - Palast Berlin",
  "Food cruise with Bateaux Mouches",
  "Grevin Wax Museum - Ticket",
  "Hard Rock Cafe Berlin – Skip the Line",
  "Historic tour of Berlin’s Old Town with a Visit to the Interactive DDR Museum - Half-Day Tour",
  "Immersive Audio Walks Berlin",
  "Immersive Audio Walks Paris",
  "Le Diamant Bleu - Gourmet Dinner Cruise on the Seine River",
  "Madame Brasserie Restaurant - Dinner at the Eiffel Tower",
  "Madame Brasserie Restaurant - Lunch at the Eiffel Tower",
  "Milan Highlights Walking Tour",
  "Panoramic Visit of Berlin",
  "Paris at Night - Walking Tour",
  "Sachsenhausen Concentration Camp - Guided Tour",
  "Third Reich and Second World War Guided Tour",
  "Trattoria en Seine - Italian Lunch Cruise in Paris",
  "Trattoria en Seine -Italian Dinner Cruise in Paris",
  "Visit Duomo with Rooftop Sky View",
];

describe("private classification — the name signal, on all 45 real products", () => {
  it("flags every product whose name says private, and only those", () => {
    for (const name of PRIVATE_BY_NAME) {
      expect(privateSignalFor({ name }), name).toBe("name");
    }
    for (const name of NOT_PRIVATE_BY_NAME) {
      expect(privateSignalFor({ name }), name).toBeNull();
    }
  });

  it("covers the whole measured set — 15 of 45", () => {
    expect(PRIVATE_BY_NAME.length + NOT_PRIVATE_BY_NAME.length).toBe(45);
    expect(PRIVATE_BY_NAME.filter((n) => isPrivateAttraction({ name: n }))).toHaveLength(15);
  });
});

describe("private classification — modality and description", () => {
  // Milan's two: neither the name nor the description says private, ONLY the
  // modality does. Without this signal the all-private city is undetectable.
  it("catches Milan from the modality name alone", () => {
    expect(
      privateSignalFor({
        name: "Visit Duomo with Rooftop Sky View",
        modalities: [{ name: "Private Tour" }],
        description: "Skip-the-line guided tour of Duomo and rooftop terraces. Small group tour.",
      }),
    ).toBe("modality");
    expect(
      privateSignalFor({ name: "Milan Highlights Walking Tour", modalities: [{ name: "Private Tour" }] }),
    ).toBe("modality");
  });

  // Berlin's three: name says nothing, the FULL description carries "Private"
  // (measured — and the 140-char summary does NOT, which is why classification
  // runs where the content is).
  it("catches the Berlin products whose description says private", () => {
    for (const name of [
      "Discover Leipzig the City of Art and Music from Berlin",
      "Historic tour of Berlin’s Old Town with a Visit to the Interactive DDR Museum - Half-Day Tour",
      "Berlin Wine Tasting and Winery Tour with a Wine Expert",
    ]) {
      expect(
        privateSignalFor({ name, modalities: [{ name: "Tour" }], description: "… your Private guide …" }),
        name,
      ).toBe("description");
    }
  });

  // THE GUARD. "Exclusive" is marketing copy on premium DINING. Matching it
  // mis-flagged these three real products, each an ordinary per-person
  // experience. If someone adds "exclusive" to the regex, this fails.
  it("never treats “exclusive” as private — the three measured false positives", () => {
    for (const name of [
      "Bustronome - Gastronomic Lunch Experience",
      "Bustronome Gastronomic Dinner Experience - Under the stars",
      "Madame Brasserie Restaurant - Lunch at the Eiffel Tower",
    ]) {
      expect(
        privateSignalFor({
          name,
          modalities: [{ name: "Lunch" }],
          description: "An exclusive gastronomic experience with panoramic views.",
        }),
        name,
      ).toBeNull();
    }
  });

  it("leaves the known holdout alone rather than guessing", () => {
    // "Discover Berlin" (EUR 219) says nothing private anywhere. It stays in
    // the default stack; the attraction_tiering diag is where that shows up.
    expect(
      privateSignalFor({
        name: "Discover Berlin",
        modalities: [{ name: "?" }],
        description: "A guided walk through the centre of Berlin.",
      }),
    ).toBeNull();
  });

  it("matches other spellings of private without matching unrelated words", () => {
    expect(privateSignalFor({ name: "Visite privée du Louvre" })).toBe("name");
    expect(privateSignalFor({ name: "Tour privado por Madrid" })).toBe("name");
    expect(privateSignalFor({ name: "Deprivation tank experience" })).toBeNull();
  });
});

describe("tierCounts", () => {
  it("counts the split and flags an all-private city (Milan)", () => {
    expect(tierCounts([{ private: true }, { private: true }, { private: true }])).toEqual({
      total: 3,
      private: 3,
      regular: 0,
      allPrivate: true,
    });
  });

  it("is not all-private when anything regular exists, and not on an empty set", () => {
    expect(tierCounts([{ private: true }, {}])).toEqual({
      total: 2,
      private: 1,
      regular: 1,
      allPrivate: false,
    });
    expect(tierCounts([]).allPrivate).toBe(false);
  });
});

describe("tabPlan — which tabs render and which opens first", async () => {
  const { tabPlan } = await import("@/components/chat/attraction-tabs");

  it("Barcelona (10 regular / 30 private): both tabs, opens on regular", () => {
    expect(tabPlan({ regular: 10, private: 30 })).toEqual({
      keys: ["regular", "private"],
      active: "regular",
    });
  });

  // The Florence case the rule exists for: one regular offer is a lone Hard
  // Rock Cafe, and opening there would claim the city has one thing to do.
  it("Florence (1 / 19): both tabs, opens on PRIVATE, not the single card", () => {
    expect(tabPlan({ regular: 1, private: 19 })).toEqual({
      keys: ["regular", "private"],
      active: "private",
    });
  });

  it("Milan (0 / 3): the empty tab is not rendered", () => {
    expect(tabPlan({ regular: 0, private: 3 })).toEqual({
      keys: ["private"],
      active: "private",
    });
  });

  it("neither tab reaches 3: opens on the fullest", () => {
    expect(tabPlan({ regular: 2, private: 1 }).active).toBe("regular");
    expect(tabPlan({ regular: 1, private: 2 }).active).toBe("private");
  });

  it("no offers at all: no tabs", () => {
    expect(tabPlan({ regular: 0, private: 0 }).keys).toEqual([]);
  });
});

describe("splitMore carries pool tiers without breaking old messages", async () => {
  const { splitMore } = await import("@/lib/chat/blocks");

  it("reads tiers when the ticket has them", () => {
    const c = 'x\n<<MORE>>\n{"key":"abc","tiers":{"regular":10,"private":30}}\n<<END>>';
    expect(splitMore(c)).toEqual({ key: "abc", tiers: { regular: 10, private: 30 } });
  });

  // A conversation saved before this shipped must keep its show-more button.
  it("still returns the key for a ticket written before tiers existed", () => {
    expect(splitMore('x\n<<MORE>>\n{"key":"abc"}\n<<END>>')).toEqual({ key: "abc" });
  });

  it("ignores a malformed tiers object rather than guessing", () => {
    const c = 'x\n<<MORE>>\n{"key":"abc","tiers":{"regular":"ten"}}\n<<END>>';
    expect(splitMore(c)).toEqual({ key: "abc" });
  });
});

describe("mixed products — private as ONE option among several", async () => {
  const { classifyAttraction } = await import("@/lib/attractions/classify");

  // Verbatim from attraction_search_cache, 2026-12-06. A EUR 48 small-group
  // ticket (funicular, castle entry, guide, cable car) that the first rule
  // filed under Private tours because of its EUR 159 upgrade.
  const montjuic = {
    name: "Barcelona Old Town and Sky Views: Montjuic Castle and Cable Car - Half-Day Tour",
    modalities: [
      { name: "Small Group Tour (Up to 15 people)", perPerson: 48 },
      { name: "Private Tour", perPerson: 159 },
    ],
    // Its description mentions the private option — which is exactly why the
    // description must NOT be consulted once a modality has spoken.
    description: "… or upgrade to a private tour with your own guide …",
  };

  // The other mixed product in the corpus: EUR 819 "Transport only" beside
  // two private upgrades.
  const tuscan = {
    name: "Tuscan Experience in Pisa, Siena, San Gimignano and Chianti",
    modalities: [
      { name: "Transport only", perPerson: 819 },
      { name: "Private Option - Low Cost", perPerson: 1093 },
      { name: "Private Option - VIP", perPerson: 1211 },
    ],
  };

  it("keeps a mixed product OUT of the private tab and tags its upgrade price", () => {
    expect(classifyAttraction(montjuic)).toEqual({
      private: false,
      signal: null,
      alsoPrivateFrom: 159,
    });
  });

  it("tags the CHEAPEST private option when there are several", () => {
    expect(classifyAttraction(tuscan)).toEqual({
      private: false,
      signal: null,
      alsoPrivateFrom: 1093,
    });
  });

  it("still flags a product whose every modality is private", () => {
    expect(
      classifyAttraction({
        name: "Visit Duomo with Rooftop Sky View",
        modalities: [{ name: "Private Tour", perPerson: 278 }],
        description: "Small group tour.",
      }),
    ).toEqual({ private: true, signal: "modality" });
  });

  // The five products the stricter "every modality private" rule would have
  // wrongly unflagged: one generically-named modality, description says
  // private, EUR 818. The modality list is uninformative, so it stays silent.
  it("lets the description decide when NO modality names private", () => {
    expect(
      classifyAttraction({
        name: "Discover Leipzig the City of Art and Music from Berlin",
        modalities: [{ name: "Tour", perPerson: 818 }],
        description: "… your Private guide …",
      }),
    ).toEqual({ private: true, signal: "description" });
  });

  it("a private-named product stays private whatever its modalities say", () => {
    expect(
      classifyAttraction({
        name: "Best of Milan: Walking Tour with Duomo and the Rooftop - Half-Day Private Tour",
        modalities: [{ name: "Tour", perPerson: 475 }],
      }).signal,
    ).toBe("name");
  });

  it("omits the tag price when the private option carries none", () => {
    const out = classifyAttraction({
      name: "Harbour Walk",
      modalities: [{ name: "Shared", perPerson: 20 }, { name: "Private Tour" }],
    });
    expect(out.private).toBe(false);
    expect(out.alsoPrivateFrom).toBeUndefined();
  });

  it("uses a group total when the private option has no per-person price", () => {
    expect(
      classifyAttraction({
        name: "Harbour Walk",
        modalities: [{ name: "Shared", perPerson: 20 }, { name: "Private Tour", groupTotal: 240 }],
      }).alsoPrivateFrom,
    ).toBe(240);
  });
});

describe("tabsInfo — what the model is told about the tabs", async () => {
  const { tabsInfo, tabPlan } = await import("@/lib/attractions/present");

  it("names the tab that opens, alongside the counts", () => {
    // Barcelona: the live case where the concierge recommended into the
    // CLOSED tab because it had no idea which one opens.
    expect(tabsInfo({ regular: 6, private: 32 })).toEqual({
      regular: 6,
      private: 32,
      opens: "regular",
      openedBy: "inventory",
    });
  });

  it("opens on private when regular is too thin to lead with (Florence)", () => {
    expect(tabsInfo({ regular: 1, private: 19 }).opens).toBe("private");
  });

  it("opens on private when it is the only tier (Milan)", () => {
    expect(tabsInfo({ regular: 0, private: 3 }).opens).toBe("private");
  });

  it("agrees with tabPlan — server and client read the SAME rule", () => {
    // The point of moving tabPlan into lib: two copies would drift, and the
    // drift would be invisible (the model recommending into a closed tab).
    for (const c of [
      { regular: 6, private: 32 },
      { regular: 1, private: 19 },
      { regular: 0, private: 3 },
      { regular: 2, private: 1 },
      { regular: 0, private: 0 },
    ]) {
      expect(tabsInfo(c).opens).toBe(tabPlan(c).active);
    }
  });

  it("the component re-exports the very same function, not a copy", async () => {
    const lib = await import("@/lib/attractions/present");
    const comp = await import("@/components/chat/attraction-tabs");
    expect(comp.tabPlan).toBe(lib.tabPlan);
  });
});

describe("intent decides the opening tab — one rule, both sides", async () => {
  const { tabPlan, tabsInfo } = await import("@/lib/attractions/present");

  // The live failure: Barcelona 6 regular / 32 private, traveller asked for a
  // private guide, counts opened Attractions & tickets and the "pick from the
  // open tab" rule then handed them a 48 EUR group ticket.
  it("opens PRIVATE when they asked, even though counts say otherwise", () => {
    expect(tabPlan({ regular: 6, private: 32 }).active).toBe("regular");
    expect(tabPlan({ regular: 6, private: 32 }, { preferPrivate: true }).active).toBe("private");
  });

  it("marks WHY it opened, so the honest line fires only for inventory", () => {
    expect(tabsInfo({ regular: 6, private: 32 }, { preferPrivate: true })).toEqual({
      regular: 6,
      private: 32,
      opens: "private",
      openedBy: "request",
    });
    // Milan: private opens because that is all there is — not a request.
    expect(tabsInfo({ regular: 0, private: 3 })).toEqual({
      regular: 0,
      private: 3,
      opens: "private",
      openedBy: "inventory",
    });
  });

  it("asked for private where there is none: falls back, and never claims a request opened it", () => {
    const out = tabsInfo({ regular: 9, private: 0 }, { preferPrivate: true });
    expect(out.opens).toBe("regular");
    expect(out.openedBy).toBe("inventory");
  });

  it("leaves the counts rule untouched when nothing was asked", () => {
    for (const c of [
      { regular: 10, private: 30 },
      { regular: 1, private: 19 },
      { regular: 2, private: 1 },
    ]) {
      expect(tabPlan(c, { preferPrivate: false }).active).toBe(tabPlan(c).active);
    }
  });
});

describe("the server note carries the decision to the client", async () => {
  const { splitMore, splitAttractions, lastAttractionIntentWasPrivate } = await import(
    "@/lib/chat/blocks"
  );
  const note = (o: Record<string, unknown>) => `x\n<<MORE>>\n${JSON.stringify(o)}\n<<END>>`;

  it("parses a note with NO key — Milan has no next batch", () => {
    expect(splitMore(note({ tiers: { regular: 0, private: 3 }, opens: "private", openedBy: "inventory" }))).toEqual({
      tiers: { regular: 0, private: 3 },
      opens: "private",
      openedBy: "inventory",
    });
  });

  it("still returns the key for a ticket written before any of this", () => {
    expect(splitMore(note({ key: "abc" }))).toEqual({ key: "abc" });
  });

  it("remembers intent across the conversation, and lets a later search clear it", () => {
    const asked = note({ opens: "private", openedBy: "request" });
    const later = note({ opens: "regular", openedBy: "inventory" });
    expect(lastAttractionIntentWasPrivate([asked])).toBe(true);
    expect(lastAttractionIntentWasPrivate([asked, "plain message"])).toBe(true);
    expect(lastAttractionIntentWasPrivate([asked, later])).toBe(false);
    expect(lastAttractionIntentWasPrivate([])).toBe(false);
  });

  const stack = (recommendedId: string, extra = "") =>
    `Here you go.\n<<ATTRACTIONS>> {"lang":"he","mock":false,"recommendedId":"${recommendedId}","offers":[` +
    `{"id":"hb-A","name":"Ticket","category":"tours","currency":"EUR","fromPrice":12},` +
    `{"id":"hb-B","name":"Private Tour","category":"tours","currency":"EUR","fromPrice":278,"private":true}` +
    `]} <<END>>${extra}`;

  it("badges a private pick when the PRIVATE tab opens (Milan, and after a request)", () => {
    const content = stack("hb-B", `\n<<MORE>>\n{"opens":"private","openedBy":"inventory"}\n<<END>>`);
    expect(splitAttractions(content).attractions?.recommendedId).toBe("hb-B");
  });

  it("still drops it when the REGULAR tab opens", () => {
    const content = stack("hb-B", `\n<<MORE>>\n{"opens":"regular","openedBy":"inventory"}\n<<END>>`);
    expect(splitAttractions(content).attractions?.recommendedId).toBeUndefined();
  });

  it("fails closed when there is no note at all", () => {
    expect(splitAttractions(stack("hb-B")).attractions?.recommendedId).toBeUndefined();
    // a regular pick is unaffected either way
    expect(splitAttractions(stack("hb-A")).attractions?.recommendedId).toBe("hb-A");
  });
});

describe("tabFillNeed — topping up the active tab from the cached pool", async () => {
  const { tabFillNeed } = await import("@/lib/attractions/present");

  // The live case: the tab said 5 and rendered 2, because the 8-card cap is
  // positional across the whole pool rather than per tier.
  it("asks for exactly the missing cards", () => {
    expect(tabFillNeed({ visible: 2, pool: 5 })).toBe(3);
  });

  it("never exceeds the card cap", () => {
    expect(tabFillNeed({ visible: 0, pool: 40 })).toBe(8);
    expect(tabFillNeed({ visible: 8, pool: 30 })).toBe(0);
  });

  it("asks for nothing when the tab already holds its pool", () => {
    expect(tabFillNeed({ visible: 2, pool: 2 })).toBe(0);
    expect(tabFillNeed({ visible: 3, pool: 1 })).toBe(0); // never negative
  });
});
