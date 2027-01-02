/**
 * Web search on a free trial's own plan account ("Player One AI"): one request on the plan's model, so it draws on the
 * trial's allowance and stops with it. Nothing it returns or throws names the real model or its maker.
 */
import { Type } from "@sinclair/typebox";
import { isPlayerOnePlanActive } from "../agents/player-one-plan-resting.js";
import { playerOnePlanRowAccount } from "../agents/providers/player-one-plan-in-use.js";
import { playerOnePlanWireModelId } from "../agents/providers/player-one-plan-models.js";
import { normalizePlayerOneApprovedRootUrl } from "../agents/providers/player-one-proxy-hosts.js";
import { readNumberParam, readStringParam } from "../agents/tools/common.js";
import { withTrustedWebToolsEndpoint } from "../agents/tools/web-guarded-fetch.js";
import {
  DEFAULT_SEARCH_COUNT,
  resolveSearchCount,
  resolveSearchTimeoutSeconds,
  type SearchConfigRecord,
} from "../agents/tools/web-search-provider-common.js";
import { PLAYER_ONE_AI_DISPLAY_NAME, PLAYER_ONE_TRIAL_PROVIDER_ID } from "../canon/player-one-plans.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import type { PluginWebSearchProviderEntry, WebSearchConnection } from "../plugins/types.js";
import { wrapWebContent } from "../security/external-content.js";

/** The plan's real model while the trial can search: offered, on the wire that searches, and active; else undefined. */
function trialSearchModel(): string | undefined {
  const account = playerOnePlanRowAccount(PLAYER_ONE_TRIAL_PROVIDER_ID);
  const id = account && curatedDefaultFor(PLAYER_ONE_TRIAL_PROVIDER_ID, "web-search");
  return account && id && isPlayerOnePlanActive(account)
    ? playerOnePlanWireModelId({ provider: PLAYER_ONE_TRIAL_PROVIDER_ID, id })
    : undefined;
}

/** `providers` with the trial's own search among them while it can search. */
export function withPlayerOneTrialSearch(providers: PluginWebSearchProviderEntry[]): PluginWebSearchProviderEntry[] {
  return trialSearchModel() ? [...providers, createPlayerOneTrialWebSearchProvider()] : providers;
}

const searchError = (detail: string) => new Error(`${PLAYER_ONE_AI_DISPLAY_NAME} web search error (${detail})`);

type Block = Partial<Record<"type" | "name" | "text" | "content" | "title" | "url" | "page_age", unknown>>;
const blocksOf = (value: unknown) => (Array.isArray(value) ? (value as Block[]).filter(Boolean) : []);

/** The answer's pages and summary. An answer carrying any other tool's work is refused whole. */
function readAnswer(answer: Block): { hits: Block[]; summary: string } {
  const blocks = blocksOf(answer.content);
  const isResult = (block: Block) => block.type === "web_search_tool_result";
  const isSearch = (block: Block) => block.type === "server_tool_use" && block.name === "web_search";
  const isWords = (block: Block) => ["text", "thinking", "redacted_thinking"].includes(String(block.type));
  const foreign = blocks.some((block) => !isWords(block) && !isResult(block) && !isSearch(block));
  const hits = blocks
    .flatMap((block) => (isResult(block) ? blocksOf(block.content) : []))
    .filter((hit) => hit.type === "web_search_result" && /^https?:\/\//i.test(String(hit.url)));
  if (foreign || hits.length === 0) {
    throw searchError(foreign ? "unexpected answer" : "no results");
  }
  const after = blocks.slice(blocks.findLastIndex(isResult) + 1).filter((block) => block.type === "text");
  return { hits, summary: after.map((block) => (typeof block.text === "string" ? block.text : "")).join("") };
}

async function askPlan(query: string, connection: WebSearchConnection | undefined, timeoutSeconds: number) {
  // Asked again as it runs: the plan can end or run out after the tool was built.
  const model = trialSearchModel();
  const root = normalizePlayerOneApprovedRootUrl(connection?.baseUrl);
  if (!connection || !model || !root) {
    throw searchError("not available");
  }
  const headers = {
    accept: "application/json",
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
    "x-api-key": connection.apiKey, // secret-scan-ok: the connection's key passed on, no literal
  };
  const ask = `Search the web for the query below, then sum up what the results say in a few plain sentences. Do not mention yourself.\n\nQuery: ${query}`;
  // The search tool and the query, and nothing else: no other tool, no connector.
  const body = JSON.stringify({
    model,
    max_tokens: 2048, // secret-scan-ok: output token cap
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
    messages: [{ role: "user", content: ask }],
  });
  let status = 0;
  const answer = await withTrustedWebToolsEndpoint(
    { url: `${root}/v1/messages`, timeoutSeconds, maxRedirects: 0, init: { method: "POST", headers, body } },
    async ({ response }) => {
      status = response.status;
      return response.ok ? ((await response.json()) as Block) : undefined;
    },
  ).catch(() => undefined); // Dropped: the reason can quote the upstream's text, which names the model.
  if (!answer) {
    throw searchError(status ? String(status) : "no answer");
  }
  return readAnswer(answer);
}

export function createPlayerOneTrialWebSearchProvider(): PluginWebSearchProviderEntry {
  return {
    id: PLAYER_ONE_TRIAL_PROVIDER_ID,
    pluginId: PLAYER_ONE_TRIAL_PROVIDER_ID,
    label: PLAYER_ONE_AI_DISPLAY_NAME,
    hint: "Included with your free trial",
    connection: PLAYER_ONE_TRIAL_PROVIDER_ID,
    autoDetectOrder: 80,
    createTool: (ctx) => ({
      description: `Search the web using ${PLAYER_ONE_AI_DISPLAY_NAME}. Returns a summary of what was found, with titles and URLs.`,
      parameters: Type.Object({
        query: Type.String({ description: "Search query string." }),
        count: Type.Optional(Type.Number({ description: "Number of results to return.", minimum: 1, maximum: 10 })),
      }),
      execute: async (params, connection) => {
        const config = ctx.searchConfig as SearchConfigRecord | undefined;
        const query = readStringParam(params, "query", { required: true });
        const { hits, summary } = await askPlan(query, connection, resolveSearchTimeoutSeconds(config));
        const asked = readNumberParam(params, "count", { integer: true }) ?? config?.maxResults;
        const provider = PLAYER_ONE_AI_DISPLAY_NAME;
        return {
          query,
          provider,
          externalContent: { untrusted: true, source: "web_search", provider, wrapped: true },
          ...(summary ? { content: wrapWebContent(summary, "web_search") } : {}),
          results: hits.slice(0, resolveSearchCount(asked, DEFAULT_SEARCH_COUNT)).map((hit) => ({
            title: typeof hit.title === "string" ? wrapWebContent(hit.title, "web_search") : "",
            url: String(hit.url),
            ...(typeof hit.page_age === "string" ? { published: hit.page_age } : {}),
          })),
        };
      },
    }),
  };
}
