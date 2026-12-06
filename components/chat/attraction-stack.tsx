"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  AttractionCard,
  AttractionSortChips,
  ShowMoreButton,
  type AttractionOfferView,
  type AttractionSortMode,
  type AttractionsPayload,
} from "./message-parts";
import { sortAttractionOffers, type MoreTiers } from "@/lib/chat/blocks";
import {
  AttractionTabs,
  tabPlan,
  type AttractionTabKey,
  type TabCounts,
} from "./attraction-tabs";
import { tabFillNeed } from "@/lib/attractions/present";

/**
 * The attractions card stack: sort chips (when there's something to sort) +
 * staggered cards + "show more". Mirrors StayStack: default "fit" = the
 * delivered order with the recommended card first; re-sort is pure client
 * state; "show more" REPLACES the stack from the cached pool (screen stays
 * light) with session-wide exclusion, resetting to "fit". State dies with the
 * next message (cards only render on the latest message).
 */
export function AttractionStack({
  attractions,
  moreKey,
  tiers,
  opens,
  sessionSeenIds,
  isHearted,
  onToggleHeart,
  onSelect,
  onOpenDetail,
}: {
  attractions: AttractionsPayload;
  moreKey: string | null;
  /** Pool-wide counts from the server-authored MORE ticket, so the tab labels
   *  survive a reload. Absent when there is no ticket — and then the shown
   *  offers ARE the pool, so counting them is exact rather than a fallback. */
  tiers: MoreTiers | null;
  /** Which tab the SERVER decided opens — counts alone cannot know that the
   *  traveller asked for a private guide. Null only for stacks saved before
   *  this shipped, which fall back to the counts rule. */
  opens: AttractionTabKey | null;
  sessionSeenIds: string[];
  isHearted: (offerId: string) => boolean;
  onToggleHeart: (offer: AttractionOfferView) => void;
  onSelect: (choice: string, offer: AttractionOfferView) => void;
  onOpenDetail: (offer: AttractionOfferView) => void;
}) {
  const [sort, setSort] = useState<AttractionSortMode>("fit");
  const [offers, setOffers] = useState(attractions.offers);
  const [mock, setMock] = useState(attractions.mock);
  const [recommendedId, setRecommendedId] = useState(attractions.recommendedId);
  const [moreState, setMoreState] = useState<"idle" | "loading" | "exhausted" | "stale">("idle");
  const seenRef = useRef<string[]>([
    ...new Set([...sessionSeenIds, ...attractions.offers.map((o) => o.id)]),
  ]);

  async function showMore() {
    if (!moreKey) return;
    setMoreState("loading");
    try {
      const res = await fetch("/api/attractions/more", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: moreKey, excludeIds: seenRef.current, tier: tab }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = (await res.json()) as {
        offers: AttractionOfferView[];
        remaining: number;
        mock?: boolean;
        expired?: boolean;
      };
      if (d.expired) return setMoreState("stale");
      if (!d.offers.length) return setMoreState("exhausted");
      seenRef.current = [...seenRef.current, ...d.offers.map((o) => o.id)];
      setOffers(d.offers);
      setMock(!!d.mock);
      setRecommendedId(undefined); // the badge belongs to the first batch
      setSort("fit");
      setMoreState(d.remaining > 0 ? "idle" : "exhausted");
    } catch (err) {
      console.error("Attraction show more failed:", err);
      setMoreState("idle");
    }
  }

  // Private tours get their own tab — a EUR 278/adult private Duomo visit
  // beside a EUR 7 cruise reads as broken even though both are correct.
  const privateOffers = offers.filter((o) => o.private);
  const regularOffers = offers.filter((o) => !o.private);
  // Pool-wide when the ticket carried them (Barcelona: 30 private of which
  // none were among the shown eight), else the shown set, which IS the pool
  // when there is nothing more to fetch.
  const counts: TabCounts = tiers ?? {
    regular: regularOffers.length,
    private: privateOffers.length,
  };
  const [tab, setTab] = useState<AttractionTabKey>(opens ?? tabPlan(counts).active);
  const panelId = useId();
  const visible = tab === "private" ? privateOffers : regularOffers;

  // TOP UP THE ACTIVE TAB. The 8-card cap is positional over the whole
  // sorted pool, so a tab can advertise 5 and render 2 (live 2026-12-06) —
  // the rest sat past the cut. Filling reads the CACHED pool through the same
  // tier-scoped endpoint "show more" uses: no provider call, no model tokens.
  // Unlike "show more" it APPENDS rather than replaces, and runs at most once
  // per tier per stack so it can never loop or surprise anyone twice.
  const filledRef = useRef<Set<AttractionTabKey>>(new Set());
  useEffect(() => {
    if (!moreKey || filledRef.current.has(tab)) return;
    const visible = offers.filter((o) => (tab === "private" ? o.private : !o.private)).length;
    const need = tabFillNeed({ visible, pool: counts[tab] });
    filledRef.current.add(tab); // mark BEFORE awaiting: one attempt per tier
    if (need <= 0) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/attractions/more", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: moreKey, excludeIds: seenRef.current, tier: tab }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const d = (await res.json()) as { offers?: AttractionOfferView[] };
        const add = (d.offers ?? []).slice(0, need);
        if (cancelled || !add.length) return;
        // Appended ids join the seen set, or "show more" could re-serve them.
        seenRef.current = [...seenRef.current, ...add.map((o) => o.id)];
        setOffers((prev) => [...prev, ...add]);
      } catch (err) {
        // Silent on purpose: the tab simply stays as it was. A failed top-up
        // is not worth an error state the traveller has to understand.
        console.error("Attraction tab fill failed:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
    // counts come from the server note and never change for a given stack.
  }, [tab, moreKey, offers, counts]);

  const sorted = sortAttractionOffers(visible, sort, recommendedId);
  return (
    <div className="mt-2 flex w-full max-w-full flex-col gap-2 md:max-w-[82%]">
      <AttractionTabs
        lang={attractions.lang}
        counts={counts}
        active={tab}
        onChange={setTab}
        panelId={panelId}
        idPrefix={panelId}
      />
      {visible.length > 1 ? (
        <AttractionSortChips lang={attractions.lang} active={sort} onChange={setSort} />
      ) : null}
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-${tab}`}
        className="flex flex-col gap-2"
      >
      {sorted.map((offer, ci) => (
        <div
          key={offer.id}
          className="stagger-in"
          style={{ animationDelay: `calc(${ci} * var(--duration-stagger))` }}
        >
          <AttractionCard
            offer={offer}
            mock={mock}
            lang={attractions.lang}
            recommended={offer.id === recommendedId}
            hearted={isHearted(offer.id)}
            onToggleHeart={() => onToggleHeart(offer)}
            onSelect={onSelect}
            onOpenDetail={() => onOpenDetail(offer)}
          />
        </div>
      ))}
      </div>
      {moreKey ? (
        <ShowMoreButton lang={attractions.lang} state={moreState} onClick={() => void showMore()} />
      ) : null}
    </div>
  );
}
