import type { Context, ProviderStreamOptions } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chatGptToken,
  CODEX,
  CODEX_URL,
  installCodexNetwork,
  resolvedCodexRow,
  type CodexNetwork,
} from "../../test/helpers/codex-network.js";
import { runProtocolProxyModel } from "./protocol-proxy-inference.js";
import { scopePromptCacheKey } from "./protocol-proxy-responses-compat.js";
import { applyReasoningEffort } from "./protocol-proxy-shared.js";

// What the ChatGPT backend receives from a proxied call, through the real Codex
// client (test/helpers/codex-network.ts: the network replaced, a WebSocket trap
// that must never open).

/** The session id a handler passes: the caller's prompt_cache_key, scoped to its API key. */
const CALLER_SESSION = scopePromptCacheKey("key-a", "caller-session");

const resolvedFor = resolvedCodexRow;

const context: Context = {
  systemPrompt: "caller system",
  messages: [{ role: "user", content: "caller input", timestamp: 1 }],
};

/**
 * A request's options as the handlers build them: the caller's effort through
 * the shared mapping and the caller's `prompt_cache_key` as the session id (the
 * Responses handler passes it), plus caller headers a handler never forwards.
 * None of the session or headers may reach the wire.
 */
function hostileOptions(signal: AbortSignal): ProviderStreamOptions {
  const options: ProviderStreamOptions = {
    signal,
    timeoutMs: 5_000,
    maxRetries: 0,
    sessionId: CALLER_SESSION,
    headers: { Authorization: "Bearer caller", "chatgpt-account-id": "acct-caller", "x-api-key": "caller" },
  };
  applyReasoningEffort(options, CODEX.api, "high");
  return options;
}

describe("a proxied ChatGPT call on the wire", () => {
  let network: CodexNetwork;

  beforeEach(() => {
    network = installCodexNetwork();
  });

  afterEach(() => {
    network.restore();
  });

  it("puts the sign-in on the ChatGPT backend alone, over SSE, as a bearer token with the token's own account id", async () => {
    const token = chatGptToken("acct-operator"); // secret-scan-ok: a fake JWT the test builds
    const resolved = resolvedFor(token);

    const message = await runProtocolProxyModel({
      resolved,
      context,
      options: hostileOptions(new AbortController().signal),
    }).result();

    expect(message.stopReason).toBe("stop");
    expect(network.sockets).toEqual([]);
    expect(network.fetches).toHaveLength(1);
    const [call] = network.fetches;
    expect(call?.url).toBe(CODEX_URL);
    expect(call?.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(call?.headers.get("chatgpt-account-id")).toBe("acct-operator");
    expect(call?.headers.get("x-api-key")).toBeNull();
    expect(JSON.stringify([...(call?.headers.entries() ?? [])])).not.toContain("caller");
    // The body is the client's own: the backend's required fields, the
    // caller's prompt and effort, and no state to continue from.
    expect(call?.body).toMatchObject({
      model: resolved.model.id,
      store: false,
      stream: true,
      instructions: "caller system",
      reasoning: { effort: "high" },
    });
    expect(call?.body).not.toHaveProperty("previous_response_id");
  });

  it("keeps the caller's cache affinity: its scoped session id is the body's prompt_cache_key and the session-id header", async () => {
    // RED while the session id was stripped on this wire: neither reached the
    // backend, and a Codex plan lost its prompt cache.
    await runProtocolProxyModel({
      resolved: resolvedFor(chatGptToken("acct-operator")),
      context,
      options: hostileOptions(new AbortController().signal),
    }).result();

    const [call] = network.fetches;
    expect(call?.body.prompt_cache_key).toBe(CALLER_SESSION);
    expect(call?.headers.get("session-id")).toBe(CALLER_SESSION);
  });

  it("opens no socket for any call, so two accounts that name one session never share one", async () => {
    // RED when the call is left on the client's default transport: it caches a
    // socket per session id, and the second account's request rode the first
    // account's socket, signed in as the first account.
    const first = chatGptToken("acct-first");
    const second = chatGptToken("acct-second");

    for (const token of [first, second]) {
      await runProtocolProxyModel({
        resolved: resolvedFor(token),
        context,
        options: hostileOptions(new AbortController().signal),
      }).result();
    }

    expect(network.sockets).toEqual([]);
    expect(network.fetches.map((call) => call.headers.get("chatgpt-account-id"))).toEqual([
      "acct-first",
      "acct-second",
    ]);
    expect(network.fetches[1]?.headers.get("authorization")).toBe(`Bearer ${second}`);
  });

  it("sends a Codex-wire row that is not the subscription's over SSE too, as the shared socket cache belongs to the wire", async () => {
    // RED when the protection is keyed on the ChatGPT connection: another
    // provider's Codex-wire row, on any host, named the same session as a
    // ChatGPT call and was handed the cached socket of the account that opened it.
    const moved = { provider: "custom-codex", baseUrl: "https://codex.example.test/backend-api" };

    await runProtocolProxyModel({
      resolved: resolvedFor(chatGptToken("acct-subscription")),
      context,
      options: hostileOptions(new AbortController().signal),
    }).result();
    await runProtocolProxyModel({
      resolved: resolvedFor(chatGptToken("acct-other"), moved),
      context,
      options: hostileOptions(new AbortController().signal),
    }).result();

    expect(network.sockets).toEqual([]);
    expect(network.fetches.map((call) => [new URL(call.url).host, call.headers.get("chatgpt-account-id")])).toEqual([
      [new URL(CODEX.baseUrl).host, "acct-subscription"],
      ["codex.example.test", "acct-other"],
    ]);
  });

  it("makes exactly one request for a call the backend refuses, on the model asked for, and no second try over any transport", async () => {
    network.refuse();
    const token = chatGptToken("acct-revoked"); // secret-scan-ok: a fake JWT the test builds
    const resolved = resolvedFor(token);

    const message = await runProtocolProxyModel({
      resolved,
      context,
      options: hostileOptions(new AbortController().signal),
    }).result();

    expect(message.stopReason).toBe("error");
    expect(message.model).toBe(resolved.model.id);
    expect(network.sockets).toEqual([]);
    expect(network.fetches.map((call) => call.url)).toEqual([CODEX_URL]);
    expect(network.fetches[0]?.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(network.fetches[0]?.headers.get("x-api-key")).toBeNull();
  });
});
