/**
 * A research card's pictures, end to end, with the production defaults of the
 * picture store (the folder under `PLAYER_ONE_STATE_DIR`, the origin from
 * `PLAYER_ONE_PUBLIC_URL`) and the boot's own cards install:
 *
 *   web_search (Brave answered by a stub) -> each thumbnail and icon fetched
 *     from a fake picture host and handed back as this instance's address;
 *     the thumbnail Brave refuses is not handed back at all
 *   web_fetch of a page -> its og:image the same way
 *   ui_show with both addresses, one bound in the data, one literal in the
 *     spec -> stored (the canon validator and the card media check accept
 *     them), read back by ui.cards.get unchanged
 *   the addresses served by the REAL avatar handler on a real HTTP server ->
 *     the bytes the picture host sent, as the type they sniffed as.
 *
 * Stubbed: the Brave connection (the provider access seam, which hands web
 * search the connection's key when it runs), the Brave API and the page (the
 * global fetch the web tools use), the page host's name lookup, and the
 * picture transport, which carries the real guarded request to a loopback
 * server.
 */

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import type { CardRecord } from "../ui-cards/types.js";

// Brave is connected and nothing else is: web search reads the connection's
// key through the seam when it runs (plan one-provider-connection, phase 4).
vi.mock("../agents/providers/provider-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/providers/provider-access.js")>();
  return {
    ...actual,
    providerAccessStatus: ({ provider }: { provider: string }) =>
      provider === "brave"
        ? { ok: true, provider, profileId: "brave:default" }
        : { ok: false, provider, reason: "not-connected" },
    resolveProviderAccess: async ({ provider }: { provider: string }) =>
      provider === "brave"
        ? { ok: true, provider, apiKey: "fixture-brave-connection-key", profileId: "brave:default" } // secret-scan-ok: inert fixture
        : { ok: false, provider, reason: "not-connected" },
  };
});

const { createA2aTestEnvironment } = await import("../a2a/a2a.test-helpers.js");
const { installUiCardsAtBoot } = await import("../ui-cards/boot.js");
const { uiCardsHandlers } = await import("../ui-cards/index.js");
type UiCardsRuntime = import("../ui-cards/index.js").UiCardsRuntime;
const { GATEWAY_CLIENT_NAMES } = await import("../gateway/protocol/client-info.js");
const { isAllowedMediaUrl } = await import("../canon/a2ui-chat-catalogue.mjs");
const { checkMediaSource, resolveMediaUrl } = await import("../ui-cards/media.js");
const { createAgentAvatarHttpHandler } = await import("../gateway/player-one-http/routes.js");
const { createWebFetchTool, createWebSearchTool } = await import("../agents/tools/web-tools.js");
const { __testing: webSearchTesting } = await import("../agents/tools/web-search.js");
const ssrf = await import("../infra/net/ssrf.js");
const { withFetchPreconnect } = await import("../test-utils/fetch-mock.js");
const { __testing: picturesTesting, createWebPictures } = await import("./store.js");
const { resolveWebPicturesDir, WEB_PICTURE_URL_PREFIX } = await import("./files.js");
const { jpeg, png, startUpstream, upstreamFetcher } = await import("./web-pictures.test-helpers.js");
type Upstream = import("./web-pictures.test-helpers.js").Upstream;

const SESSION = "agent:main:main";
const ORIGIN = "https://player-one.example.org";
const OPERATOR = {
  connect: { role: "operator", scopes: ["operator.admin"], client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } },
};
const PAGE_URL = "https://news.example.org/2026/10/harbour-ferries";
const THUMB = jpeg(200, 133);
const ICON = png(32, 32);
const LEAD = jpeg(1200, 630);

const BRAVE_ANSWER = {
  web: {
    results: [
      {
        title: "Harbour ferries return to the night timetable",
        url: PAGE_URL,
        description: "The ferries run until midnight again.",
        thumbnail: { src: "https://imgs.search.brave.com/sig-1/rs:fit:200:200:1:0/g:ce/ferry.jpg" },
        meta_url: { favicon: "https://imgs.search.brave.com/sig-2/rs:fit:32:32:1:0/g:ce/news-icon" },
      },
      {
        title: "Ferry timetables",
        url: "https://ferries.example.org/timetables",
        description: "Every crossing, every day.",
        thumbnail: { src: "https://imgs.search.brave.com/sig-3/rs:fit:200:200:1:0/g:ce/refused.jpg" },
      },
    ],
  },
};

const PAGE = `<!doctype html><html><head><title>Harbour ferries</title>
<meta property="og:image" content="https://cdn.example.org/images/ferry-lead.jpg"></head>
<body><article><h1>Harbour ferries return to the night timetable</h1>
<p>The harbour ferries will run until midnight again from Monday, the operator said, after a summer of early finishes.</p>
<p>The last sailing from the central pier leaves at 23:40, with the return from the island at 23:55.</p></article></body></html>`;

let env: ReturnType<typeof createA2aTestEnvironment>;
let runtime: UiCardsRuntime;
let upstream: Upstream;
let gateway: http.Server;
let gatewayPort = 0;
const priorFetch = global.fetch;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function getCard(uiId: string): Promise<CardRecord | null> {
  const respond = vi.fn();
  await uiCardsHandlers["ui.cards.get"]({
    params: { uiId, sessionKey: SESSION },
    respond: respond as never,
    req: { type: "req", id: "get", method: "ui.cards.get" },
    client: OPERATOR as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return (respond.mock.calls[0]?.[1] as { card: CardRecord | null } | undefined)?.card ?? null;
}

/** One GET of an address's path from the gateway's own HTTP surface. */
function serve(address: string): Promise<{ status: number; type: string | undefined; body: Buffer }> {
  const url = new URL(address);
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: gatewayPort, path: `${url.pathname}${url.search}` }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, type: res.headers["content-type"], body: Buffer.concat(chunks) }),
        );
      })
      .on("error", reject);
  });
}

beforeEach(async () => {
  picturesTesting.reset();
  webSearchTesting.SEARCH_CACHE.clear();
  env = createA2aTestEnvironment("web-pictures-e2e-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", ORIGIN);
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", "");
  runtime = installUiCardsAtBoot();

  upstream = await startUpstream({
    "/sig-1/rs:fit:200:200:1:0/g:ce/ferry.jpg": { headers: { "Content-Type": "image/jpeg" }, body: THUMB },
    "/sig-2/rs:fit:32:32:1:0/g:ce/news-icon": { headers: { "Content-Type": "image/png" }, body: ICON },
    "/sig-3/rs:fit:200:200:1:0/g:ce/refused.jpg": { status: 403, body: "Forbidden" },
    "/images/ferry-lead.jpg": { headers: { "Content-Type": "image/jpeg" }, body: LEAD },
  });

  // The web tools' own fetches: Brave's API and the page.
  global.fetch = withFetchPreconnect(
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://api.search.brave.com/")) {
        return new Response(JSON.stringify(BRAVE_ANSWER), { headers: { "content-type": "application/json" } });
      }
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    }),
  );
  vi.spyOn(ssrf, "resolvePinnedHostnameWithPolicy").mockImplementation(async (hostname) => {
    const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
    const addresses = ["93.184.216.34"];
    return { hostname: normalized, addresses, lookup: ssrf.createPinnedLookup({ hostname: normalized, addresses }) };
  });

  const handler = createAgentAvatarHttpHandler({ stateDir: env.directory, logger: { warn: () => {} } });
  gateway = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  gatewayPort = (gateway.address() as AddressInfo).port;
});

afterEach(async () => {
  gateway.closeAllConnections();
  await new Promise<void>((resolve) => gateway.close(() => resolve()));
  await upstream.close();
  runtime.dispose();
  global.fetch = priorFetch;
  vi.restoreAllMocks();
  env.dispose();
});

describe("a research card's pictures, end to end", () => {
  it("are fetched once, handed to the agent as this instance's addresses, stored on the card and served", async () => {
    // One store for the turn, as createPlayerOneTools makes it: the production
    // folder and origin, only the transport pointed at the picture host.
    const pictures = createWebPictures({ deps: { fetchPicture: upstreamFetcher(upstream) } });
    const config = {
      tools: {
        web: {
          search: { provider: "brave" },
          fetch: { cacheTtlMinutes: 0, firecrawl: { enabled: false } },
        },
      },
    };
    const search = createWebSearchTool({ config, sandboxed: true, pictures });
    const fetchTool = createWebFetchTool({ config, sandboxed: false, pictures });

    const textOf = (result: { content?: Array<{ type: string; text?: string }> } | undefined) =>
      result?.content?.[0]?.text ?? "{}";

    // 1. The search: Brave's thumbnail and icon become ours; the refused one is gone.
    const searched = JSON.parse(textOf(await search?.execute?.("call-search", { query: "harbour ferries" }))) as {
      results: Array<Record<string, { src: string } | undefined>>;
    };
    const thumbnail = searched.results[0]?.thumbnail?.src ?? "";
    const logo = searched.results[0]?.logo?.src ?? "";
    expect(thumbnail.startsWith(`${ORIGIN}${WEB_PICTURE_URL_PREFIX}/`)).toBe(true);
    expect(logo.startsWith(`${ORIGIN}${WEB_PICTURE_URL_PREFIX}/`)).toBe(true);
    expect(searched.results[1]).not.toHaveProperty("thumbnail");

    // 2. The page: its og:image becomes ours.
    const fetched = JSON.parse(textOf(await fetchTool?.execute?.("call-fetch", { url: PAGE_URL }))) as {
      preview?: { src: string };
    };
    const lead = fetched.preview?.src ?? "";
    expect(lead).toMatch(new RegExp(`^${ORIGIN}${WEB_PICTURE_URL_PREFIX}/[0-9a-f]{32}/ferry-lead\\.jpg$`));

    // The bytes live in the state dir's runtime cache, one file per picture.
    const kept = fs.readdirSync(resolveWebPicturesDir()).filter((name) => !name.startsWith("."));
    expect(kept).toHaveLength(3);
    expect(resolveWebPicturesDir()).toBe(path.join(env.directory, "cache", "web-pictures"));

    // 3. Every address passes the canon's allow-list and the card media check,
    //    and resolves to itself on a read.
    for (const address of [thumbnail, logo, lead]) {
      expect(isAllowedMediaUrl(address)).toBe(true);
      expect(checkMediaSource(address)).toEqual({ ok: true, source: { src: address } });
      expect(
        resolveMediaUrl({ src: address }, { origin: ORIGIN, workspaceId: null, signer: null, nowSeconds: 0 }),
      ).toBe(address);
    }

    // 4. The agent's card: the lead bound in the data, the thumbnail literal in the spec.
    const uiShow = runtime.tools.uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });
    const shown = JSON.parse(
      (
        await uiShow.execute("call-show", {
          title: "Harbour ferries",
          components: [
            { id: "root", component: "Column", children: ["lead", "name", "thumb"] },
            { id: "lead", component: "Image", url: { path: "/lead" }, variant: "header", description: "The ferry" },
            { id: "name", component: "Text", text: "Harbour ferries return to the night timetable" },
            { id: "thumb", component: "Image", url: thumbnail, variant: "smallFeature" },
          ],
          data: { lead },
        })
      ).content[0]?.text ?? "{}",
    ) as { uiId?: string; status?: string; error?: string };
    expect(shown.error, JSON.stringify(shown)).toBeUndefined();
    expect(shown.status).toBe("shown");
    const card = await getCard(shown.uiId ?? "");
    expect(card?.data).toEqual({ lead });
    expect(JSON.stringify(card?.spec)).toContain(thumbnail);

    // 5. The gateway serves each address: the picture host's bytes, as their sniffed type.
    for (const [address, bytes, type] of [
      [lead, LEAD, "image/jpeg"],
      [thumbnail, THUMB, "image/jpeg"],
      [logo, ICON, "image/png"],
    ] as const) {
      const served = await serve(address);
      expect(served.status, address).toBe(200);
      expect(served.type).toBe(type);
      expect(served.body.equals(bytes)).toBe(true);
    }
    // Fetched once each, the refused one once.
    expect(upstream.hits.map((hit) => hit.path).toSorted()).toEqual([
      "/images/ferry-lead.jpg",
      "/sig-1/rs:fit:200:200:1:0/g:ce/ferry.jpg",
      "/sig-2/rs:fit:32:32:1:0/g:ce/news-icon",
      "/sig-3/rs:fit:200:200:1:0/g:ce/refused.jpg",
    ]);
  });
});
