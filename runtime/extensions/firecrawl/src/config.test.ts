import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FIRECRAWL_MAX_AGE_MS,
  DEFAULT_FIRECRAWL_SCRAPE_TIMEOUT_SECONDS,
  DEFAULT_FIRECRAWL_SEARCH_TIMEOUT_SECONDS,
  resolveFirecrawlMaxAgeMs,
  resolveFirecrawlOnlyMainContent,
  resolveFirecrawlScrapeTimeoutSeconds,
  resolveFirecrawlSearchTimeoutSeconds,
} from "./config.js";

describe("firecrawl config helpers", () => {
  it("defaults the scrape settings", () => {
    expect(resolveFirecrawlOnlyMainContent()).toBe(true);
    expect(resolveFirecrawlMaxAgeMs()).toBe(DEFAULT_FIRECRAWL_MAX_AGE_MS);
    expect(resolveFirecrawlScrapeTimeoutSeconds()).toBe(DEFAULT_FIRECRAWL_SCRAPE_TIMEOUT_SECONDS);
    expect(resolveFirecrawlSearchTimeoutSeconds()).toBe(DEFAULT_FIRECRAWL_SEARCH_TIMEOUT_SECONDS);
  });

  it("respects positive numeric overrides for scrape and cache behavior", () => {
    const cfg = {
      tools: {
        web: {
          fetch: {
            firecrawl: {
              onlyMainContent: false,
              maxAgeMs: 1234,
              timeoutSeconds: 42,
            },
          },
        },
      },
    } as PlayerOneConfig;

    expect(resolveFirecrawlOnlyMainContent(cfg)).toBe(false);
    expect(resolveFirecrawlMaxAgeMs(cfg)).toBe(1234);
    expect(resolveFirecrawlMaxAgeMs(cfg, 77.9)).toBe(77);
    expect(resolveFirecrawlScrapeTimeoutSeconds(cfg)).toBe(42);
    expect(resolveFirecrawlScrapeTimeoutSeconds(cfg, 19.8)).toBe(19);
    expect(resolveFirecrawlSearchTimeoutSeconds(9.7)).toBe(9);
  });
});
