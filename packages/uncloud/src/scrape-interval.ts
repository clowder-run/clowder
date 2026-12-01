/**
 * Seconds between Alloy scrapes, chosen per cluster. 30s is the default; 15s draws finer charts
 * for about twice the samples, disk writes and storage.
 */
export const scrapeIntervals = [15, 30] as const;

export type ScrapeInterval = (typeof scrapeIntervals)[number];

export const DEFAULT_SCRAPE_INTERVAL: ScrapeInterval = 30;

/** A cluster's interval; clusters set up before it was configurable (or holding an unknown value) scrape every 30s. */
export function scrapeIntervalOf(
    config: { scrapeIntervalSeconds?: number } | null | undefined,
): ScrapeInterval {
    return (
        scrapeIntervals.find((seconds) => seconds === config?.scrapeIntervalSeconds) ??
        DEFAULT_SCRAPE_INTERVAL
    );
}
