"use client";

// Attraction detail modal — mirrors StayDetailModal's shell (phase-tinted scrim,
// rounded panel, token-timed float in/out, Escape + scroll-lock) with
// attraction content: gallery + description + meta (category · duration · from
// price) + what's-included. Content is fetched lazily on open from
// /api/attractions/detail; every state degrades gracefully.

import { useCallback, useEffect, useRef, useState } from "react";
import type { AttractionDetail } from "@/lib/attractions/types";
import {
  attractionCategoryLabel,
  HeartButton,
  LoadingDots,
  type Lang,
} from "./message-parts";
import SnapGallery from "./snap-gallery";

const T = {
  he: {
    from: "החל מ־",
    perPerson: "לאדם",
    // A group total must read as a TOTAL — "לקבוצה" alone could pass for a
    // rate. The two labels are the only thing telling a traveller whether the
    // number multiplies by party size.
    perGroup: "סה״כ לקבוצה",
    highlights: "עיקרי החוויה",
    whatsIncluded: "מה כלול",
    options: "אפשרויות הזמנה",
    travelers: "משתתפים",
    forN: (n: number) => `ל-${n}`,
    decrease: "פחות משתתפים",
    increase: "יותר משתתפים",
    close: "סגירה",
    heart: "שמור למועדפים",
    unheart: "הסר מהמועדפים",
    mock: "נתוני דמה",
    select: "בחירה",
    selected: "בחרתי",
    contentNote: "התמונות והתיאור לא נטענו כרגע — אלה הפרטים שכן זמינים.",
    error: "הפרטים לא זמינים כרגע. אפשר לנסות שוב מאוחר יותר.",
  },
  en: {
    from: "from",
    perPerson: "per person",
    perGroup: "total for the group",
    highlights: "Highlights",
    whatsIncluded: "What's included",
    options: "Booking options",
    travelers: "Travelers",
    forN: (n: number) => `for ${n}`,
    decrease: "Fewer travelers",
    increase: "More travelers",
    close: "Close",
    heart: "Save to favorites",
    unheart: "Remove from favorites",
    mock: "Test data",
    select: "Select",
    selected: "Selected",
    contentNote: "Photos and the description couldn't load right now — here's what we do have.",
    error: "Details are unavailable right now. Try again later.",
  },
};

function money(amount: number, currency?: string): string {
  if (currency === "USD") return `$${amount}`;
  if (currency === "EUR") return `€${amount}`;
  return `${amount} ${currency ?? ""}`.trim();
}

function durationLabel(mins: number): string {
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function XIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

/** The modal's close affordance — a soft minimal X inside a phase-tinted cloud
 *  (matches the stays modal). */
function CloudCloseButton({ label, onClose }: { label: string; onClose: () => void }) {
  return (
    <button
      type="button"
      onClick={onClose}
      aria-label={label}
      className="group relative flex h-9 w-11 flex-none items-center justify-center transition-transform duration-150 ease-out hover:scale-110 active:scale-95"
    >
      <span aria-hidden className="absolute inset-x-0 bottom-0.5 top-2.5 rounded-full bg-c-accent-soft transition-[filter] duration-150 group-hover:brightness-105" />
      <span aria-hidden className="absolute start-1.5 top-1 h-5 w-5 rounded-full bg-c-accent-soft transition-[filter] duration-150 group-hover:brightness-105" />
      <span aria-hidden className="absolute end-1.5 top-1.5 h-4 w-4 rounded-full bg-c-accent-soft transition-[filter] duration-150 group-hover:brightness-105" />
      <XIcon className="relative z-[1] mt-0.5 h-4 w-4 text-c-accent" />
    </button>
  );
}

export function AttractionDetailModal({
  attractionId,
  name,
  categoryLabel,
  area,
  durationMinutes,
  fromPrice,
  currency,
  lang,
  hearted,
  onToggleHeart,
  onClose,
  onSelect,
}: {
  attractionId: string;
  name: string;
  /** Provider's own label, display-when-present — same field and same rule as
   *  the card. Both surfaces must agree, or one gets "fixed" wrongly later. */
  categoryLabel?: string;
  area?: string;
  durationMinutes?: number;
  fromPrice?: number; // absent = no price line (never "0")
  currency: string;
  lang: Lang;
  hearted?: boolean;
  onToggleHeart?: () => void;
  onClose: () => void;
  onSelect: (choice: string) => void;
}) {
  const L = T[lang];
  const [detail, setDetail] = useState<AttractionDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [closing, setClosing] = useState(false);
  // Party size for the in-modal price math (default 2 adults; the conversation
  // stays conversational — numbers live here). Pure client state.
  const [party, setParty] = useState(2);
  const closeTimer = useRef<number | null>(null);

  const requestClose = useCallback(() => {
    if (closing) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      onClose();
      return;
    }
    setClosing(true);
    closeTimer.current = window.setTimeout(onClose, 150); // keep in sync with --duration-quick
  }, [closing, onClose]);
  useEffect(() => () => { if (closeTimer.current) window.clearTimeout(closeTimer.current); }, []);

  useEffect(() => {
    let alive = true;
    fetch("/api/attractions/detail", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attractionId }),
    })
      .then((res) => (res.ok ? res.json() : Promise.reject(res.status)))
      .then((d: AttractionDetail) => alive && setDetail(d))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [attractionId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && requestClose();
    window.addEventListener("keydown", onKey);
    const prev = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.documentElement.style.overflow = prev;
    };
  }, [requestClose]);

  const metaBits = [
    categoryLabel ? attractionCategoryLabel(lang, categoryLabel) : null,
    durationMinutes ? durationLabel(durationMinutes) : null,
    area,
  ].filter(Boolean);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center p-3 sm:items-center sm:p-6" role="dialog" aria-modal="true" aria-label={name}>
      <button
        type="button"
        aria-label={L.close}
        onClick={requestClose}
        className="absolute inset-0 backdrop-blur-sm"
        style={{
          background: "color-mix(in srgb, var(--c-bg-1) 60%, rgba(2,8,23,0.35))",
          opacity: closing ? 0 : 1,
          transition: "opacity var(--duration-quick) var(--ease-smooth-out)",
        }}
      />
      <div
        dir={lang === "he" ? "rtl" : "ltr"}
        className={`${closing ? "modal-exit" : "modal-enter"} scroll-soft relative z-[1] max-h-[85dvh] w-full max-w-lg overflow-y-auto rounded-panel border border-c-border bg-c-surface shadow-float`}
      >
        <div className="sticky top-0 z-[1] flex items-start justify-between gap-3 border-b border-c-border bg-c-surface/95 px-5 py-4 backdrop-blur">
          <div className="min-w-0">
            <h2 dir="auto" className="font-display truncate text-lg font-bold text-c-ink">{name}</h2>
            <p dir="auto" className="mt-0.5 truncate text-xs text-c-muted">{metaBits.join(" · ")}</p>
          </div>
          <div className="flex flex-none items-center gap-1">
            {onToggleHeart ? (
              <HeartButton active={!!hearted} onToggle={onToggleHeart} label={hearted ? L.unheart : L.heart} />
            ) : null}
            <CloudCloseButton label={L.close} onClose={requestClose} />
          </div>
        </div>

        <div className="px-5 py-4">
          {failed ? (
            <p dir="auto" className="py-8 text-center text-sm text-c-muted">{L.error}</p>
          ) : !detail ? (
            <div className="flex justify-center py-10"><LoadingDots /></div>
          ) : (
            <>
              {detail.contentUnavailable ? (
                <p dir="auto" className="rounded-card bg-c-accent-soft/60 px-3 py-2 text-xs text-c-muted">
                  {L.contentNote}
                </p>
              ) : null}
              {detail.images.length > 0 ? (
                <SnapGallery images={detail.images} imgClass="h-44 w-64" slidePx={264} />
              ) : null}

              {typeof fromPrice === "number" ? (
                <p dir="auto" className="mt-3 flex items-baseline gap-1.5 text-c-accent">
                  <span className="text-xs text-c-muted">{L.from}</span>
                  <span dir="ltr" className="text-xl font-bold tabular-nums">{money(fromPrice, currency)}</span>
                  <span className="text-xs text-c-muted">{L.perPerson}</span>
                </p>
              ) : null}

              {detail.description ? (
                <p dir="auto" className="mt-3 text-sm leading-relaxed text-c-muted">{detail.description}</p>
              ) : null}

              {detail.highlights && detail.highlights.length > 0 ? (
                <div className="mt-4">
                  <h3 dir="auto" className="font-display text-base font-bold text-c-ink">{L.highlights}</h3>
                  <ul dir="auto" className="mt-2 flex flex-col gap-1.5">
                    {detail.highlights.map((item) => (
                      <li key={item} className="flex items-start gap-2 text-sm text-c-muted">
                        <span aria-hidden className="mt-[7px] h-1.5 w-1.5 flex-none rounded-full bg-c-accent" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {detail.included && detail.included.length > 0 ? (
                <div className="mt-4">
                  <h3 dir="auto" className="font-display text-base font-bold text-c-ink">{L.whatsIncluded}</h3>
                  <ul dir="auto" className="mt-2 flex flex-col gap-1.5">
                    {detail.included.map((item) => (
                      <li key={item} className="flex items-start gap-2 text-sm text-c-muted">
                        <svg aria-hidden viewBox="0 0 24 24" className="mt-0.5 h-4 w-4 flex-none text-c-accent" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M20 6 9 17l-5-5" />
                        </svg>
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {detail.modalities && detail.modalities.length > 0 ? (
                <div className="mt-5">
                  {/* heading + inline party stepper — changing it recalculates
                      every per-person modality total in place, no chat message */}
                  <div dir="auto" className="flex items-center justify-between gap-3">
                    <h3 className="font-display text-base font-bold text-c-ink">{L.options}</h3>
                    <div className="flex items-center gap-2" role="group" aria-label={L.travelers}>
                      <button
                        type="button"
                        aria-label={L.decrease}
                        disabled={party <= 1}
                        onClick={() => setParty((p) => Math.max(1, p - 1))}
                        className="flex h-7 w-7 items-center justify-center rounded-full border border-c-border text-c-accent transition-colors hover:bg-c-accent-soft disabled:opacity-40"
                      >
                        −
                      </button>
                      <span className="min-w-[1.25rem] text-center text-sm font-semibold text-c-ink tabular-nums">
                        {party}
                      </span>
                      <button
                        type="button"
                        aria-label={L.increase}
                        disabled={party >= 9}
                        onClick={() => setParty((p) => Math.min(9, p + 1))}
                        className="flex h-7 w-7 items-center justify-center rounded-full border border-c-border text-c-accent transition-colors hover:bg-c-accent-soft disabled:opacity-40"
                      >
                        +
                      </button>
                    </div>
                  </div>
                  <div className="mt-2 flex flex-col gap-2">
                    {detail.modalities.map((m) => {
                      const priceText =
                        typeof m.perPerson === "number"
                          ? party > 1
                            ? `${money(m.perPerson * party, currency)} ${L.forN(party)} · ${money(m.perPerson, currency)} ${L.perPerson}`
                            : `${money(m.perPerson, currency)} ${L.perPerson}`
                          : typeof m.groupTotal === "number"
                            ? `${money(m.groupTotal, currency)} ${L.perGroup}`
                            : "";
                      return (
                        <div key={m.name} className="rounded-card border border-c-border px-3 py-2.5">
                          <div dir="auto" className="text-sm font-semibold text-c-ink">
                            {m.name}
                            {m.durationMinutes ? (
                              <span dir="ltr" className="ms-2 text-[11px] font-normal text-c-muted tabular-nums">
                                {durationLabel(m.durationMinutes)}
                              </span>
                            ) : null}
                          </div>
                          {priceText ? (
                            <div dir="auto" className="mt-2">
                              <button
                                type="button"
                                onClick={() =>
                                  onSelect(`${L.selected}: ${name}, ${m.name}, ${priceText}`)
                                }
                                className="rounded-full border border-c-accent/40 bg-c-surface px-3 py-1.5 text-xs text-c-accent transition-colors hover:bg-c-accent hover:text-c-on-accent"
                              >
                                {priceText}
                              </button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <button
                type="button"
                onClick={() =>
                  onSelect(
                    `${L.selected}: ${name}${area ? `, ${area}` : ""}${
                      typeof fromPrice === "number"
                        ? `, ${L.from} ${money(fromPrice, currency)} ${L.perPerson}`
                        : ""
                    }`,
                  )
                }
                className="mt-5 w-full rounded-full bg-c-accent px-4 py-2.5 text-sm font-semibold text-c-on-accent transition-opacity hover:opacity-90"
              >
                {L.select}
              </button>

              {detail.mock ? <p dir="auto" className="mt-3 text-[10px] text-c-muted">{L.mock}</p> : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
