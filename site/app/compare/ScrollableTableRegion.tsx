"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "../components/ContentPage.module.css";

const SCROLL_HINT = "If columns are hidden, scroll sideways or use the left and right arrow keys.";

/**
 * A named, horizontally scrollable table region (#412).
 *
 * The server render always includes the hint and one keyboard stop, so the
 * table stays usable before scripts run or when they are blocked. After
 * hydration each region measures itself independently: when every column
 * fits, the hint, its description reference, and the extra stop are removed.
 * If the region gains room while it has keyboard focus, removal waits until
 * focus leaves, so focus is never dropped or stolen.
 */
export function ScrollableTableRegion({
  label,
  hintId,
  children,
}: {
  label: string;
  hintId: string;
  children: ReactNode;
}) {
  const regionRef = useRef<HTMLDivElement>(null);
  const removalPendingRef = useRef(false);
  const [needsScrollCue, setNeedsScrollCue] = useState(true);

  useEffect(() => {
    const region = regionRef.current;
    if (!region) return;

    const measure = () => {
      // Below 720px the table is replaced by cards (display: none). Keep the
      // current state there; the ResizeObserver re-measures when it returns.
      if (region.clientWidth === 0) return;
      const overflows = region.scrollWidth > region.clientWidth + 1;
      if (overflows) {
        removalPendingRef.current = false;
        setNeedsScrollCue(true);
      } else if (document.activeElement === region) {
        removalPendingRef.current = true;
      } else {
        removalPendingRef.current = false;
        setNeedsScrollCue(false);
      }
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    if (region.firstElementChild) observer.observe(region.firstElementChild);
    window.addEventListener("resize", measure);
    document.fonts?.addEventListener("loadingdone", measure);
    document.fonts?.ready.then(measure).catch(() => undefined);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, []);

  return <>
    <p id={hintId} className={styles.scrollHint} hidden={!needsScrollCue}>{SCROLL_HINT}</p>
    <div
      ref={regionRef}
      className={styles.tableWrap}
      role="region"
      aria-label={label}
      aria-describedby={needsScrollCue ? hintId : undefined}
      // A scrollable region needs a keyboard stop so arrow keys can scroll
      // it without a pointer (#412); the stop is removed when columns fit.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={needsScrollCue ? 0 : undefined}
      onBlur={() => {
        if (removalPendingRef.current) {
          removalPendingRef.current = false;
          setNeedsScrollCue(false);
        }
      }}
    >
      {children}
    </div>
  </>;
}
