import { Type } from "@sinclair/typebox";
import { jsonResult, readNumberParam, readStringParam } from "player-one/plugin-sdk/agent-runtime";
import type { PlayerOneConfig } from "player-one/plugin-sdk/plugin-entry";
import { resolveWebToolConnection } from "player-one/plugin-sdk/provider-web-search";
import {
  resolveFirecrawlMaxAgeMs,
  resolveFirecrawlOnlyMainContent,
  resolveFirecrawlScrapeTimeoutSeconds,
} from "./config.js";
import { runFirecrawlScrape } from "./firecrawl-client.js";

function optionalStringEnum<const T extends readonly string[]>(values: T, options: { description?: string } = {}) {
  return Type.Optional(
    Type.Unsafe<T[number]>({
      type: "string",
      enum: [...values],
      ...options,
    }),
  );
}

const FirecrawlScrapeToolSchema = Type.Object(
  {
    url: Type.String({ description: "HTTP or HTTPS URL to scrape via Firecrawl." }),
    extractMode: optionalStringEnum(["markdown", "text"] as const, {
      description: 'Extraction mode ("markdown" or "text"). Default: markdown.',
    }),
    maxChars: Type.Optional(
      Type.Number({
        description: "Maximum characters to return.",
        minimum: 100,
      }),
    ),
    onlyMainContent: Type.Optional(
      Type.Boolean({
        description: "Keep only main content when Firecrawl supports it.",
      }),
    ),
    maxAgeMs: Type.Optional(
      Type.Number({
        description: "Maximum Firecrawl cache age in milliseconds.",
        minimum: 0,
      }),
    ),
    proxy: optionalStringEnum(["auto", "basic", "stealth"] as const, {
      description: 'Firecrawl proxy mode ("auto", "basic", or "stealth").',
    }),
    storeInCache: Type.Optional(
      Type.Boolean({
        description: "Whether Firecrawl should store the scrape in its cache.",
      }),
    ),
    timeoutSeconds: Type.Optional(
      Type.Number({
        description: "Timeout in seconds for the Firecrawl scrape request.",
        minimum: 1,
      }),
    ),
  },
  { additionalProperties: false },
);

/** The tool runs on the Firecrawl connection, read when it runs; not connected, it answers why. */
export function createFirecrawlScrapeTool(ctx: { config?: PlayerOneConfig }) {
  return {
    name: "firecrawl_scrape",
    label: "Firecrawl Scrape",
    description:
      "Scrape a page using Firecrawl v2/scrape. Useful for JS-heavy or bot-protected pages where plain web_fetch is weak.",
    parameters: FirecrawlScrapeToolSchema,
    execute: async (_toolCallId: string, rawParams: Record<string, unknown>) => {
      const url = readStringParam(rawParams, "url", { required: true });
      const extractMode = readStringParam(rawParams, "extractMode") === "text" ? "text" : "markdown";
      const maxChars = readNumberParam(rawParams, "maxChars", { integer: true });
      const maxAgeMs = readNumberParam(rawParams, "maxAgeMs", { integer: true });
      const timeoutSeconds = readNumberParam(rawParams, "timeoutSeconds", {
        integer: true,
      });
      const proxyRaw = readStringParam(rawParams, "proxy");
      const proxy = proxyRaw === "basic" || proxyRaw === "stealth" || proxyRaw === "auto" ? proxyRaw : undefined;
      const onlyMainContent = typeof rawParams.onlyMainContent === "boolean" ? rawParams.onlyMainContent : undefined;
      const storeInCache = typeof rawParams.storeInCache === "boolean" ? rawParams.storeInCache : undefined;

      // A web search account, asked for on purpose: the agent named this tool, so a key kept out of web search
      // serves it only when none of the provider's other keys can.
      const resolved = await resolveWebToolConnection({
        tool: "firecrawl_scrape",
        provider: "firecrawl",
        config: ctx.config,
        use: { kind: "web-search", onPurpose: true, automatic: false },
      });
      if (!resolved.ok) {
        return jsonResult(resolved.result);
      }
      return jsonResult(
        await runFirecrawlScrape({
          connection: resolved.connection,
          url,
          extractMode,
          maxChars,
          onlyMainContent: resolveFirecrawlOnlyMainContent(ctx.config, onlyMainContent),
          maxAgeMs: resolveFirecrawlMaxAgeMs(ctx.config, maxAgeMs),
          proxy,
          storeInCache,
          timeoutSeconds: resolveFirecrawlScrapeTimeoutSeconds(ctx.config, timeoutSeconds),
        }),
      );
    },
  };
}
