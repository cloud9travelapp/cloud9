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

/** Which signal (if any) marks this activity private — the provider's own
 *  words, in the order they are trustworthy. Returns null when nothing says
 *  private: an unmarked product stays in the default stack. */
export function privateSignalFor(input: {
  name?: string;
  modalityNames?: string[];
  description?: string;
}): PrivateSignal | null {
  if (input.name && PRIVATE_RE.test(input.name)) return "name";
  // Milan's "Visit Duomo with Rooftop Sky View" and "Milan Highlights Walking
  // Tour" say nothing private in name OR description — only the modality does.
  // Without this signal the all-private city would not even be detectable.
  if (input.modalityNames?.some((m) => PRIVATE_RE.test(m))) return "modality";
  if (input.description && PRIVATE_RE.test(input.description)) return "description";
  return null;
}

export function isPrivateAttraction(input: {
  name?: string;
  modalityNames?: string[];
  description?: string;
}): boolean {
  return privateSignalFor(input) !== null;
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
