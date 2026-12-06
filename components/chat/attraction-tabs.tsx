"use client";

import { useRef } from "react";
import type { Lang } from "./message-parts";

/**
 * Tabs for the attractions stack: "Attractions & tickets" | "Private tours".
 *
 * Only TWO tabs. A third, "Guided tours", was measured and rejected: across
 * 274 cached products the name signal and the provider's own `included` field
 * disagreed on 23% of them (28 named a tour with no guide listed, 21 listing a
 * guide without being named one), segmentation is absent on all 339 offers,
 * and duration is known-unreliable. Nothing came close to the private rule's
 * zero false positives, so the category is not claimed.
 *
 * Counts are POOL-wide, not on-screen: Barcelona has 30 private tours of which
 * none reached the visible eight, so an on-screen count showed nothing at all.
 *
 * A tab must never read as another filled pill — the sort chips sit beside it
 * until the sort-menu round, and two filled pills reading as one selection is
 * the confusion this replaces. Hence underline + weight, no fill, no radius.
 */
export type AttractionTabKey = "regular" | "private";

const T: Record<Lang, { regular: string; private: string; listLabel: string }> = {
  he: {
    regular: "אטרקציות וכרטיסים",
    private: "סיורים פרטיים",
    listLabel: "סוגי חוויות",
  },
  en: {
    regular: "Attractions & tickets",
    private: "Private tours",
    listLabel: "Experience types",
  },
};

export type TabCounts = Record<AttractionTabKey, number>;

/** Which tabs to render, and which opens first.
 *  A tab with zero offers is not rendered; one category means no tabs at all.
 *  Default: the first tab with at least 3 offers, else the fullest — so
 *  Florence (1 regular, 19 private) cannot open on a lone Hard Rock Cafe. */
export function tabPlan(counts: TabCounts): {
  keys: AttractionTabKey[];
  active: AttractionTabKey;
} {
  const keys = (["regular", "private"] as const).filter((k) => counts[k] > 0);
  if (keys.length === 0) return { keys: [], active: "regular" };
  const firstSubstantial = keys.find((k) => counts[k] >= 3);
  const fullest = [...keys].sort((a, b) => counts[b] - counts[a])[0];
  return { keys: [...keys], active: firstSubstantial ?? fullest };
}

export function AttractionTabs({
  lang,
  counts,
  active,
  onChange,
  panelId,
  idPrefix,
}: {
  lang: Lang;
  counts: TabCounts;
  active: AttractionTabKey;
  onChange: (key: AttractionTabKey) => void;
  /** The card stack this controls — associated both ways for screen readers. */
  panelId: string;
  idPrefix: string;
}) {
  const { keys } = tabPlan(counts);
  const refs = useRef<Partial<Record<AttractionTabKey, HTMLButtonElement | null>>>({});

  // The count is dir="ltr" (numbers always are), so an inline-start margin ON
  // THE SPAN resolves against the SPAN's direction and lands on the far side
  // in Hebrew — measured 0px gap in RTL against 6px in LTR. The spacing
  // belongs to the row, which inherits the page direction, so it is a flex
  // gap on the button instead.
  const label = (k: AttractionTabKey) => (
    <>
      <span>{T[lang][k]}</span>
      <span dir="ltr" className="text-xs font-normal tabular-nums opacity-70">
        {counts[k]}
      </span>
    </>
  );

  if (keys.length < 2) {
    // One category needs no tabs — just the heading, so nothing suggests a
    // choice that does not exist. Same gap fix as the tabs.
    return keys.length === 1 ? (
      <div dir="auto" className="flex items-center gap-1.5 text-sm font-semibold text-c-ink">
        <span>{T[lang][keys[0]]}</span>
        <span dir="ltr" className="text-xs font-normal text-c-muted tabular-nums">
          {counts[keys[0]]}
        </span>
      </div>
    ) : null;
  }

  // Arrow keys move between tabs (roving tabindex: only the active tab is in
  // the tab order). In Hebrew the arrows mirror, so ArrowRight moves towards
  // the start of the row the way it looks on screen.
  function onKeyDown(e: React.KeyboardEvent) {
    const rtl = lang === "he";
    const i = keys.indexOf(active);
    let next = i;
    if (e.key === "ArrowRight") next = rtl ? i - 1 : i + 1;
    else if (e.key === "ArrowLeft") next = rtl ? i + 1 : i - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = keys.length - 1;
    else return;
    e.preventDefault();
    const clamped = (next + keys.length) % keys.length;
    const key = keys[clamped];
    onChange(key);
    refs.current[key]?.focus();
  }

  return (
    <div
      dir="auto"
      role="tablist"
      aria-label={T[lang].listLabel}
      onKeyDown={onKeyDown}
      className="flex flex-wrap items-end gap-5 border-b border-c-border"
    >
      {keys.map((k) => (
        <button
          key={k}
          ref={(el) => {
            refs.current[k] = el;
          }}
          id={`${idPrefix}-tab-${k}`}
          role="tab"
          type="button"
          aria-selected={k === active}
          aria-controls={panelId}
          tabIndex={k === active ? 0 : -1}
          onClick={() => onChange(k)}
          // 44px on mobile — a thumb target, not a text-sized one. Height
          // comes from min-height rather than a heavier-looking control, and
          // relaxes on desktop where the pointer is precise.
          className={`-mb-px inline-flex min-h-11 items-center gap-1.5 border-b-2 py-2 text-sm transition-colors md:min-h-0 ${
            k === active
              ? "border-c-accent font-semibold text-c-ink"
              : "border-transparent text-c-muted hover:text-c-ink"
          }`}
        >
          {label(k)}
        </button>
      ))}
    </div>
  );
}
