"use client";

import { useEffect, useState } from "react";
import { discardResponseBody } from "../../lib/discard-body.mjs";

export type CommunityStats = {
  generatedAt: string;
  metrics: {
    installations: number;
    activeInstallations30d: number;
    jobsAssessed: number;
    applicationsSubmitted: number;
    offers: number;
  };
  timeline: Array<{ day: string; assessed: number; submitted: number }>;
  /** Absent in payloads from relays older than the weekly/monthly change. */
  periods?: {
    weekly: Array<{ start: string; assessed: number; submitted: number }>;
    monthly: Array<{ start: string; assessed: number; submitted: number }>;
  };
  breakdowns: {
    ats: Array<{ label: string; count: number }>;
    seniority: Array<{ label: string; count: number }>;
    outcomes: Array<{ label: string; count: number }>;
  };
  privacy: { aggregateOnly: true; minimumSegmentCount: number; identityCollected: false };
  disclosure: { includesHistoricalBackfill: true };
};

export function useCommunityStats() {
  const [data, setData] = useState<CommunityStats | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/community-stats", { signal: controller.signal, headers: { accept: "application/json" } })
      .then(async (response) => {
        if (!response.ok) {
          discardResponseBody(response);
          throw new Error("stats unavailable");
        }
        return response.json() as Promise<CommunityStats>;
      })
      .then(setData)
      .catch((reason: unknown) => {
        if (!(reason instanceof DOMException && reason.name === "AbortError")) setError(true);
      });
    return () => controller.abort();
  }, []);

  return { data, error, loading: !data && !error };
}

export const compactNumber = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
export const fullNumber = new Intl.NumberFormat("en");

/** True only when every lifetime counter shown publicly is a real number. */
export function hasLifetimeCounters(data: CommunityStats | null): data is CommunityStats {
  if (!data) return false;
  const { installations, jobsAssessed, applicationsSubmitted } = data.metrics ?? {};
  return [installations, jobsAssessed, applicationsSubmitted].every((value) => typeof value === "number" && Number.isFinite(value));
}
