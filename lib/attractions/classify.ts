import type { AttractionOffer } from "./types";

/**
 * Private-tour classification — which offers leave the default card stack and
 * live behind the "סיורים פרטיים" / "Private tours" chip.
 *
 * EVERY RULE HERE WAS MEASURED on 53 live activities across Paris, Berlin and
 * Milan (2026-12-03), not assumed. What the measurement killed:
 *
 * - **The provider's own segmentation is unusable**: 0 of 56 cached offers
 *   carry `categoryLabel` at all. Not a tuning problem — the field is absent.
 * - **Price relative to the city median is structurally broken**: Berlin's
 *   median is EUR 241.96 and Milan's is 278.35, i.e. the medians ARE private
 *   tours. Where the premium class dominates (Berlin 13 of 21, Milan 3 of 3)
 *   a median rule calls the majority "normal" — exactly backwards. Hence NO
 *   price signal in v1, and no threshold fitted to 53 rows.
 * - **"exclusive" must NOT count.** It is marketing copy on premium DINING:
 *   matching it mis-flagged Bustronome (EUR 112 and 65) and Madame Brasserie
 *   (EUR 101) — three false positives, every one of them a normal per-person
 *   product. `private` alone produced zero false positives.
 * - **The 140-char `summary` is worthless as a signal**: it adds 0 offers over
 *   the name, while the FULL description adds 4. So classification runs where
 *   the content is, not off the offer.
 *
 * Combined (name OR modality OR description) caught 23 of 24, zero false
 * positives. The one holdout is Berlin's "Discover Berlin" (EUR 219), which
 * says nothing private anywhere — it stays in the default stack rather than
 * being guessed at, and the `attraction_tiering` diag makes that visible.
 */

/** private / privat(e) / privato / privada / privé(e). Deliberately NOT
 *  "exclusive" — see the false positives above.
 *  The leading \b is load-bearing: without it "de·privat·ion" matches, and a
 *  sensory-deprivation experience would vanish from the default stack. */
const PRIVATE_RE = /\b(priva[td]|priv[ée])/i;

export type PrivateSignal = "name" | "modality" | "description";

type ModalityLike = { name: string; perPerson?: number; groupTotal?: number };

export type AttractionClassification = {
  /** Belongs in the Private tours tab. */
  private: boolean;
  signal: PrivateSignal | null;
  /** Set ONLY on a mixed product — private is one bookable option among
   *  several, so the card stays in Attractions & tickets at its non-private
   *  price and carries an "also available as a private tour" tag with this
   *  from-price. Counted once, never in the Private tab. */
  alsoPrivateFrom?: number;
};

/**
 * MEASURED 2026-12-06 on 282 cached products, after the first rule shipped and
 * mis-filed a real offer.
 *
 * The modality signal used to fire when ANY modality named private, which
 * flagged "Barcelona Old Town and Sky Views: Montjuic Castle and Cable Car"
 * as a private tour. It is a EUR 48 small-group ticket whose SECOND modality
 * is a EUR 159 private upgrade — so a ticketed attraction sat in the Private
 * tab, displaying the small-group price. Two products in the corpus are this
 * shape (the other: a Tuscan day trip, EUR 819 "Transport only" beside
 * private options at 1093 and 1211).
 *
 * The obvious repair — "private only when EVERY modality is private" — was
 * measured too, and would have flipped SEVEN products, five of them wrongly:
 * Leipzig (EUR 818), Berlin Old Town (724), a winery tour (467) and a boat
 * cruise (341) each have ONE generically-named "Tour" modality and a
 * description that says private. Demoting the description there would push
 * EUR 800 private tours back into Attractions & tickets — the exact symptom
 * the tabs exist to prevent.
 *
 * So the modality signal only speaks when it has something to say: it decides
 * only when at least one modality NAMES private. Otherwise it is silent and
 * the description is still heard. Exactly the two mixed products change.
 */
export function classifyAttraction(input: {
  name?: string;
  modalities?: ModalityLike[];
  description?: string;
}): AttractionClassification {
  if (input.name && PRIVATE_RE.test(input.name)) return { private: true, signal: "name" };

  const mods = input.modalities ?? [];
  const priv = mods.filter((m) => PRIVATE_RE.test(m.name ?? ""));
  if (priv.length > 0) {
    // All of them → a private product (Milan's Duomo: one modality, private).
    if (priv.length === mods.length) return { private: true, signal: "modality" };
    // Some of them → MIXED. Regular, tagged, and the description is NOT
    // consulted: a product offering a private upgrade describes it in prose,
    // which is why Montjuic's description says private too.
    const prices = priv
      .map((m) => m.perPerson ?? m.groupTotal)
      .filter((n): n is number => typeof n === "number" && n > 0);
    return {
      private: false,
      signal: null,
      ...(prices.length ? { alsoPrivateFrom: Math.min(...prices) } : {}),
    };
  }

  // No modality names private → the modality list is uninformative ("Tour"),
  // so the description still decides, as it did before.
  if (input.description && PRIVATE_RE.test(input.description))
    return { private: true, signal: "description" };
  return { private: false, signal: null };
}

export function isPrivateAttraction(input: {
  name?: string;
  modalities?: ModalityLike[];
  description?: string;
}): boolean {
  return classifyAttraction(input).private;
}

/** Tiering summary for the diag — a silent misclassification should be one
 *  SQL query away, not something a user discovers. */
export function tierCounts(
  offers: Array<Pick<AttractionOffer, "private">>,
): { total: number; private: number; regular: number; allPrivate: boolean } {
  const priv = offers.filter((o) => o.private).length;
  return {
    total: offers.length,
    private: priv,
    regular: offers.length - priv,
    // The Milan case: nothing regular to fall back to.
    allPrivate: offers.length > 0 && priv === offers.length,
  };
}
