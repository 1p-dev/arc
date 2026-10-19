#!/usr/bin/env node
/**
 * Post-install patches for pi-ai's dist files. Runs from this package's
 * postinstall hook, so the patches apply wherever the package is installed
 * (dev checkouts and production npm installs alike).
 *
 * Guard 1: Assert the retired console.anthropic.com OAuth endpoint is absent.
 * Anthropic migrated endpoints; tokens obtained via the old endpoint produce
 * refresh tokens that fail with 403. Pi now ships the correct endpoint, so this
 * is a guard rather than a rewrite.
 *
 * Patch 2: Restore Player One's Anthropic safety-stop error texts in the Anthropic
 * messages adapter. Upstream 0.8x maps a `refusal` stop to the raw
 * `stop_details.explanation` (or a generic fallback) and maps the legacy
 * `sensitive` stop to an error with no message at all, which downstream
 * renders as "An unknown error occurred". The pre-0.8x behaviour (via the
 * retired @mariozechner__pi-ai@0.61.1 patch) prefixed refusals with
 * "Anthropic refused the request" and gave `sensitive` a descriptive
 * message; error classification and operator-facing copy rely on those
 * texts, so they are restored here.
 *
 * Run: node scripts/patch-pi-ai-oauth-urls.mjs
 */

import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");
const lines = (...values) => values.join("\n");

// npm (production installs) can nest duplicate pi-ai copies under the other
// pi packages, and module resolution picks the NEAREST one -- a patch applied
// only to the top-level copy silently misses the one pi-coding-agent actually
// loads (found live: the emptied catalogue did not take effect on mai because
// ModelRuntime resolved the nested duplicate). pnpm dev layouts symlink a
// single copy, so the nested paths simply skip there.
function piAiTargets(subpath) {
  return [
    join(repoRoot, "node_modules/@earendil-works/pi-ai", subpath),
    join(repoRoot, "node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai", subpath),
    join(repoRoot, "node_modules/@earendil-works/pi-agent-core/node_modules/@earendil-works/pi-ai", subpath),
  ];
}

/**
 * Every patch outcome, checked once at the end by `verifyOutcomes`.
 *
 * The pi packages are pinned to exact versions, so a pattern that stops
 * matching is never a legitimate upstream upgrade -- it is drift that removes
 * the behaviour the patch exists to provide. The remaining OAuth patches are
 * what let the runtime tell a rejected refresh credential from a transient
 * provider failure for providers it does not yet refresh itself (#14 moves
 * them one at a time); without them every rejection reads as unclassified, is
 * treated as transient, and retries on a timer forever. That degradation is
 * invisible: the patch logs a warning, postinstall still exits 0, and the
 * classifier quietly has nothing to classify with. The `oauth URLs`
 * patch sat in exactly that state -- its target file moved in 0.82.0, so it
 * skipped on every install for as long as anyone had been running it.
 *
 * So an unlanded patch now fails the install instead of warning.
 *
 * `PLAYER_ONE_PI_PATCH_ALLOW_DRIFT=1` bypasses the gate while deliberately moving to
 * a new pi version, when the patches are expected to miss until rewritten.
 */
const patchOutcomes = [];

function recordOutcome(label, group, status, detail) {
  patchOutcomes.push({ label, group, status, detail });
}

/**
 * Apply string replacements to a dist file once, guarded by a sentinel
 * comment. Replacement is all or nothing: if upstream changed only some of the
 * target strings, nothing is written and no sentinel is stamped, so a
 * half-applied patch can never ship.
 *
 * `group` marks alternatives that share one sentinel, where exactly one member
 * is expected to match: the group passes when any member lands.
 */
function applyPatch({ label, group, target, targets, sentinel, replacements }) {
  const candidates = targets ?? [target];
  const present = candidates.filter((candidate) => existsSync(candidate));
  if (present.length === 0) {
    console.log(`patch-pi-ai: ${label}: target not found`);
    recordOutcome(label, group, "no-target", candidates[0]);
    return;
  }
  for (const one of present) {
    applyPatchToFile({ label, group, target: one, sentinel, replacements });
  }
}

function applyPatchToFile({ label, group, target, sentinel, replacements }) {
  const where = target.includes("pi-coding-agent")
    ? " (nested: pi-coding-agent)"
    : target.includes("pi-agent-core")
      ? " (nested: pi-agent-core)"
      : "";
  let content = readFileSync(target, "utf-8");
  if (content.includes(sentinel)) {
    console.log(`patch-pi-ai: ${label}${where}: already patched`);
    recordOutcome(label, group, "already", target);
    return;
  }

  const missing = replacements.filter(([old]) => !content.includes(old));
  if (missing.length === replacements.length) {
    console.log(`patch-pi-ai: ${label}${where}: patterns not found`);
    recordOutcome(label, group, "all-missing", target);
    return;
  }
  if (missing.length > 0) {
    console.warn(
      `patch-pi-ai: ${label}${where}: PARTIAL MATCH (${missing.length}/${replacements.length} patterns missing), not patching; upstream changed, update the patch`,
    );
    recordOutcome(label, group, "partial", target);
    return;
  }

  for (const [old, replacement] of replacements) {
    content = content.replaceAll(old, replacement);
  }

  // Append the sentinel so shipped sourcemap line numbers stay valid, and
  // write via rename so a pnpm hard link into the content-addressed store is
  // broken rather than written through.
  content = content + "\n" + sentinel + "\n";
  const tmp = target + ".patch-tmp";
  writeFileSync(tmp, content, "utf-8");
  renameSync(tmp, target);
  console.log(`patch-pi-ai: ${label}${where}: applied`);
  recordOutcome(label, group, "applied", target);
}

/**
 * Anthropic retired `console.anthropic.com` for OAuth; credentials minted
 * against it produce refresh tokens that fail with 403. This used to be a
 * string patch against `dist/utils/oauth/anthropic.js`, but pi moved the module
 * to `dist/auth/oauth/anthropic.js` and now ships the correct endpoint itself,
 * so the patch matched nothing and skipped silently on every install.
 *
 * A guard is the honest replacement: assert the retired host is gone rather
 * than rewrite a file that no longer needs rewriting. If a future pi version
 * reintroduces it, this fails the install instead of shipping credentials that
 * die on their first refresh.
 */
function assertRetiredAnthropicOAuthEndpointAbsent() {
  const offenders = [];
  for (const target of piAiTargets("dist/auth/oauth/anthropic.js")) {
    if (!existsSync(target)) {
      continue;
    }
    if (readFileSync(target, "utf-8").includes("console.anthropic.com")) {
      offenders.push(target);
    }
  }
  if (offenders.length === 0) {
    console.log("patch-pi-ai: retired Anthropic OAuth endpoint: absent (ok)");
    return;
  }
  recordOutcome("retired Anthropic OAuth endpoint", undefined, "guard-failed", offenders[0]);
  console.error(
    `patch-pi-ai: retired Anthropic OAuth endpoint: console.anthropic.com is back in ${offenders.join(", ")}`,
  );
}

assertRetiredAnthropicOAuthEndpointAbsent();

// createProvider closes over its models array and serves it from getModels(),
// so replacing the public `.models` property alone changes nothing (found live
// on mai: getModels() still returned 1,116 models). getModels must be
// overridden too. Two entries share one v2 sentinel: "upgrade" matches files
// carrying the v1 property-only patch, "fresh" matches pristine files;
// whichever matches applies and the other logs patterns-not-found harmlessly.
applyPatch({
  label: "empty builtin catalogue v2 (upgrade)",
  group: "builtin-catalogue",
  targets: piAiTargets("dist/providers/all.js"),
  sentinel: "/* patched: builtin catalogue emptied v2 */",
  replacements: [
    [
      "].map((provider) => ({ ...provider, models: [] }));",
      "].map((provider) => ({ ...provider, models: [], getModels: () => [] }));",
    ],
  ],
});

applyPatch({
  label: "empty builtin catalogue v2 (fresh)",
  group: "builtin-catalogue",
  targets: piAiTargets("dist/providers/all.js"),
  sentinel: "/* patched: builtin catalogue emptied v2 */",
  replacements: [
    [
      "        zaiProvider(),\n        zaiCodingCnProvider(),\n    ];\n}",
      "        zaiProvider(),\n        zaiCodingCnProvider(),\n        // Player One: the baked-in catalogue (1,000+ models across ~40 providers) is\n        // dead inventory here -- Player One's curated overlay, models.json entries and\n        // provider discovery are the only model sources. Provider objects stay\n        // intact (auth/OAuth/baseUrl/api all live on them); only the model\n        // lists are emptied. getModels() must be overridden as well: it serves\n        // the original array from createProvider's closure.\n    ].map((provider) => ({ ...provider, models: [], getModels: () => [] }));\n}",
    ],
  ],
});

applyPatch({
  label: "anthropic cache diagnostics",
  targets: piAiTargets("dist/api/anthropic-messages.js"),
  sentinel: "/* patched: anthropic cache diagnostics */",
  replacements: [
    [
      "    const betaFeatures = [];\n    if (useFineGrainedToolStreamingBeta) {",
      '    const betaFeatures = [];\n    if (process.env.PLAYER_ONE_ANTHROPIC_CACHE_DIAGNOSIS === "1") {\n        betaFeatures.push("cache-diagnosis-2026-04-07");\n    }\n    if (useFineGrainedToolStreamingBeta) {',
    ],
    [
      '                if (event.type === "message_start") {\n                    output.responseId = event.message.id;',
      '                if (event.type === "message_start") {\n                    output.responseId = event.message.id;\n                    if (event.message.diagnostics !== undefined) {\n                        output.cacheDiagnostics = event.message.diagnostics;\n                    }',
    ],
  ],
});

// The Anthropic wire carries tool arguments twice over: `content_block_start`
// has an `input` field, and `input_json_delta` events stream the same object as
// text. Anthropic itself always sends `input: {}` and streams the deltas, so
// upstream finalises the block from the delta buffer alone -- at
// `content_block_stop` it overwrites `arguments` with the parsed buffer
// unconditionally.
//
// A provider that ships the complete `input` up front and streams no delta
// leaves that buffer empty, so the overwrite replaces real arguments with `{}`
// and every parameterised tool call reaches the runtime empty (old tracker #334,
// found on Kimi K3's coding subscription; any Anthropic-compatible relay can do
// it). Skipping the overwrite when nothing was streamed keeps the inline input.
//
// Only the content_block_stop occurrence is patched. The identical call in
// content_block_delta runs only after a delta arrived, so its buffer is
// non-empty by construction -- hence the comment and `delete` in the anchor,
// which pin this to the finalisation site.
applyPatch({
  label: "anthropic inline tool arguments",
  targets: piAiTargets("dist/api/anthropic-messages.js"),
  sentinel: "/* patched: anthropic inline tool arguments */",
  replacements: [
    [
      "                            block.arguments = parseStreamingJson(block.partialJson);\n" +
        "                            // Finalize in-place and strip the scratch buffer so replay only\n" +
        "                            // carries parsed arguments.\n" +
        "                            delete block.partialJson;",
      '                            if (typeof block.partialJson === "string" && block.partialJson.trim() !== "") {\n' +
        "                                block.arguments = parseStreamingJson(block.partialJson);\n" +
        "                            }\n" +
        "                            // Finalize in-place and strip the scratch buffer so replay only\n" +
        "                            // carries parsed arguments. When nothing was streamed the\n" +
        "                            // arguments set on content_block_start stand: some providers\n" +
        "                            // send the whole input there and emit no delta at all.\n" +
        "                            delete block.partialJson;",
    ],
  ],
});

applyPatch({
  label: "anthropic safety-stop messages",
  targets: piAiTargets("dist/api/anthropic-messages.js"),
  sentinel: "/* patched: anthropic safety-stop messages */",
  replacements: [
    [
      "errorMessage: stopDetails?.explanation || `The model refused to complete the request`,",
      'errorMessage: typeof stopDetails?.explanation === "string" && stopDetails.explanation.trim()\n' +
        "                    ? `Anthropic refused the request: ${stopDetails.explanation.trim()}`\n" +
        '                    : "Anthropic refused the request.",',
    ],
    [
      '        case "sensitive": // Content flagged by safety filters (not yet in SDK types)\n' +
        '            return { stopReason: "error" };',
      '        case "sensitive": // Content flagged by safety filters (not yet in SDK types)\n' +
        "            return {\n" +
        '                stopReason: "error",\n' +
        '                errorMessage: "Anthropic blocked the response because its safety filters marked the request as sensitive.",\n' +
        "            };",
    ],
  ],
});

// The Codex (ChatGPT) backend's prompt cache follows the `session-id` header as
// well as the body's `prompt_cache_key`, and pi sets both from the chat's own
// session id. The runtime now gives every chat of an agent one
// `prompt_cache_key` (#849), and on mai the second chat still read 0 of 30,313
// prompt tokens from the cache, because its `session-id` header was still its
// own.
//
// The official Codex client keeps the two together. For a root session
// `responses_session_id()` returns `prompt_cache_key()`; `x-client-request-id`
// and `thread-id` carry the thread's own id (codex-rs/core/src/client.rs).
// The `inherited_cache` case of
// `websocket_handshake_includes_attestation_for_chatgpt_codex_responses`
// (codex-rs/core/src/client_tests.rs) asserts exactly that shape: `session-id`
// is the shared cache key and `thread-id` stays the thread's. Read at
// openai/codex main 4b1c0c30dabd, 2026-09-25; both files last changed in
// dbb875d23cfd.
//
// So `session-id` takes the request's `prompt_cache_key` when it carries one,
// and `thread-id` names the chat whenever the two differ. `x-client-request-id`,
// the per-chat WebSocket cache and its `previous_response_id` continuation stay
// keyed on the chat, as before. A request without a key (retention "none")
// keeps pi's headers unchanged.
applyPatch({
  label: "codex session header follows the prompt cache key",
  targets: piAiTargets("dist/api/openai-codex-responses.js"),
  sentinel: "/* patched: codex session header follows the prompt cache key */",
  replacements: [
    [
      lines(
        "            const websocketRequestId = codexSessionId || uuidv7();",
        "            const sseHeaders = buildSSEHeaders(model.headers, options?.headers, accountId, apiKey, codexSessionId);",
        "            const websocketHeaders = buildWebSocketHeaders(model.headers, options?.headers, accountId, apiKey, websocketRequestId);",
      ),
      lines(
        "            const websocketRequestId = codexSessionId || uuidv7();",
        "            // Player One: the session-id header follows the request's prompt_cache_key, as the",
        "            // official Codex client's does (codex-rs/core/src/client.rs, the inherited_cache",
        "            // handshake case in client_tests.rs, openai/codex 4b1c0c30dabd). #849.",
        '            const cacheSessionHeader = typeof body?.prompt_cache_key === "string" && body.prompt_cache_key ? body.prompt_cache_key : undefined;',
        "            const sseHeaders = buildSSEHeaders(model.headers, options?.headers, accountId, apiKey, codexSessionId, cacheSessionHeader);",
        "            const websocketHeaders = buildWebSocketHeaders(model.headers, options?.headers, accountId, apiKey, websocketRequestId, cacheSessionHeader);",
      ),
    ],
    [
      lines(
        "function buildSSEHeaders(initHeaders, additionalHeaders, accountId, token, sessionId) {",
        "    const headers = buildBaseCodexHeaders(initHeaders, additionalHeaders, accountId, token);",
        '    headers.set("OpenAI-Beta", "responses=experimental");',
        '    headers.set("accept", "text/event-stream");',
        '    headers.set("content-type", "application/json");',
        "    if (sessionId) {",
        '        headers.set("session-id", sessionId);',
        '        headers.set("x-client-request-id", sessionId);',
        "    }",
      ),
      lines(
        "function buildSSEHeaders(initHeaders, additionalHeaders, accountId, token, sessionId, cacheSessionId) {",
        "    const headers = buildBaseCodexHeaders(initHeaders, additionalHeaders, accountId, token);",
        '    headers.set("OpenAI-Beta", "responses=experimental");',
        '    headers.set("accept", "text/event-stream");',
        '    headers.set("content-type", "application/json");',
        "    if (sessionId) {",
        '        headers.set("session-id", cacheSessionId || sessionId);',
        '        headers.set("x-client-request-id", sessionId);',
        "        if (cacheSessionId && cacheSessionId !== sessionId) {",
        '            headers.set("thread-id", sessionId);',
        "        }",
        "    }",
      ),
    ],
    [
      lines(
        "function buildWebSocketHeaders(initHeaders, additionalHeaders, accountId, token, requestId) {",
        "    const headers = buildBaseCodexHeaders(initHeaders, additionalHeaders, accountId, token);",
      ),
      lines(
        "function buildWebSocketHeaders(initHeaders, additionalHeaders, accountId, token, requestId, cacheSessionId) {",
        "    const headers = buildBaseCodexHeaders(initHeaders, additionalHeaders, accountId, token);",
      ),
    ],
    [
      lines(
        '    headers.set("x-client-request-id", requestId);',
        '    headers.set("session-id", requestId);',
        "    return headers;",
      ),
      lines(
        '    headers.set("x-client-request-id", requestId);',
        '    headers.set("session-id", cacheSessionId || requestId);',
        "    if (cacheSessionId && cacheSessionId !== requestId) {",
        '        headers.set("thread-id", requestId);',
        "    }",
        "    return headers;",
      ),
    ],
  ],
});

const oauthRefreshResponseEvidenceSource = lines(
  'const PLAYER_ONE_OAUTH_REFRESH_FAILURE = Symbol.for("player-one.pi-oauth-refresh-failure.v1");',
  "const OAUTH_REFRESH_ERROR_CODES = new Set([",
  '    "access_denied",',
  '    "authentication_error",',
  '    "invalid_client",',
  '    "invalid_grant",',
  '    "invalid_refresh_token",',
  '    "invalid_request",',
  '    "invalid_request_error",',
  '    "invalid_scope",',
  '    "permission_error",',
  '    "refresh_token_expired",',
  '    "refresh_token_invalidated",',
  '    "refresh_token_reused",',
  '    "refresh_token_revoked",',
  '    "server_error",',
  '    "temporarily_unavailable",',
  '    "token_expired",',
  '    "unauthorized_client",',
  '    "unsupported_grant_type",',
  "]);",
  "function tagOAuthRefreshFailure(error, metadata) {",
  "    const tagged = error instanceof Error ? error : new Error(String(error));",
  "    if (!tagged[PLAYER_ONE_OAUTH_REFRESH_FAILURE]) {",
  "        tagged[PLAYER_ONE_OAUTH_REFRESH_FAILURE] = metadata;",
  "    }",
  "    return tagged;",
  "}",
  "function normalizeOAuthRefreshErrorCode(value) {",
  '    if (typeof value !== "string")',
  "        return undefined;",
  "    const code = value.trim().toLowerCase();",
  "    return OAUTH_REFRESH_ERROR_CODES.has(code) ? code : undefined;",
  "}",
  "function readOAuthRefreshErrorCode(text) {",
  "    try {",
  "        const body = JSON.parse(text);",
  '        if (!body || typeof body !== "object" || Array.isArray(body))',
  "            return undefined;",
  '        const nested = body.error && typeof body.error === "object" && !Array.isArray(body.error)',
  "            ? body.error",
  "            : undefined;",
  "        for (const candidate of [",
  '            typeof body.error === "string" ? body.error : undefined,',
  "            nested?.code,",
  "            nested?.type,",
  "            body.code,",
  "            body.type,",
  "        ]) {",
  "            const code = normalizeOAuthRefreshErrorCode(candidate);",
  "            if (code)",
  "                return code;",
  "        }",
  "    }",
  "    catch { }",
  "    return undefined;",
  "}",
  "function rejectedOAuthRefreshMetadata(status, body) {",
  "    const oauthErrorCode = readOAuthRefreshErrorCode(body);",
  "    return {",
  '        stage: "credential_exchange",',
  '        response: "rejected",',
  "        status,",
  "        ...(oauthErrorCode ? { oauthErrorCode } : {}),",
  "    };",
  "}",
);

applyPatch({
  label: "OpenAI Codex OAuth refresh response evidence",
  targets: piAiTargets("dist/auth/oauth/openai-codex.js"),
  sentinel: "/* patched: OpenAI Codex OAuth refresh response evidence */",
  replacements: [
    [
      'const JWT_CLAIM_PATH = "https://api.openai.com/auth";',
      lines('const JWT_CLAIM_PATH = "https://api.openai.com/auth";', oauthRefreshResponseEvidenceSource),
    ],
    [
      lines(
        "async function readTokenResponse(response, operation) {",
        "    if (!response.ok) {",
        '        const text = await response.text().catch(() => "");',
        "        throw new Error(`OpenAI Codex token ${operation} failed (${response.status}): ${text || response.statusText}`);",
        "    }",
        "    const rawJson = await response.json();",
        "    const json = rawJson;",
        '    if (!json?.access_token || !json.refresh_token || typeof json.expires_in !== "number") {',
        "        throw new Error(`OpenAI Codex token ${operation} response missing fields: ${JSON.stringify(json)}`);",
        "    }",
        "    return {",
        "        access: json.access_token,",
        "        refresh: json.refresh_token,",
        "        expires: Date.now() + json.expires_in * 1000,",
        "    };",
        "}",
      ),
      lines(
        "async function readTokenResponse(response, operation) {",
        '    const refreshStage = operation === "refresh";',
        "    if (!response.ok) {",
        '        const text = await response.text().catch(() => "");',
        "        const error = new Error(refreshStage",
        "            ? `OpenAI Codex token refresh failed (${response.status})`",
        "            : `OpenAI Codex token ${operation} failed (${response.status}): ${text || response.statusText}`);",
        "        if (refreshStage) {",
        "            throw tagOAuthRefreshFailure(error, rejectedOAuthRefreshMetadata(response.status, text));",
        "        }",
        "        throw error;",
        "    }",
        "    let rawJson;",
        "    try {",
        "        rawJson = await response.json();",
        "    }",
        "    catch (error) {",
        "        if (refreshStage) {",
        "            throw tagOAuthRefreshFailure(error, {",
        '                stage: "credential_exchange",',
        '                response: "invalid_success",',
        "                status: response.status,",
        "            });",
        "        }",
        "        throw error;",
        "    }",
        "    const json = rawJson;",
        '    if (!json?.access_token || !json.refresh_token || typeof json.expires_in !== "number") {',
        "        const error = new Error(refreshStage",
        '            ? "OpenAI Codex token refresh response missing fields"',
        "            : `OpenAI Codex token ${operation} response missing fields: ${JSON.stringify(json)}`);",
        "        if (refreshStage) {",
        "            throw tagOAuthRefreshFailure(error, {",
        '                stage: "credential_exchange",',
        '                response: "invalid_success",',
        "                status: response.status,",
        "            });",
        "        }",
        "        throw error;",
        "    }",
        "    return {",
        "        access: json.access_token,",
        "        refresh: json.refresh_token,",
        "        expires: Date.now() + json.expires_in * 1000,",
        "    };",
        "}",
      ),
    ],
    [
      "        throw new Error(`OpenAI Codex token refresh error: ${error instanceof Error ? error.message : String(error)}`);",
      lines(
        "        throw tagOAuthRefreshFailure(",
        "            new Error(`OpenAI Codex token refresh error: ${error instanceof Error ? error.message : String(error)}`, { cause: error }),",
        "            {",
        '                stage: "credential_exchange",',
        '                response: "none",',
        "            },",
        "        );",
      ),
    ],
  ],
});

// Pi's OAuth API exposes one opaque refresh promise. Tag only the provider
// stages that Player One must distinguish to avoid turning a secondary request or a
// pre-exchange discovery failure into a permanent sign-out. The Symbol
// contract carries stage + response/status and an optional exact allowlisted
// OAuth error code; Player One still makes the explicit terminal decision.
applyPatch({
  label: "GitHub Copilot OAuth refresh stages",
  targets: piAiTargets("dist/auth/oauth/github-copilot.js"),
  sentinel: "/* patched: GitHub Copilot OAuth refresh stages */",
  replacements: [
    [
      'const COPILOT_API_VERSION = "2026-06-01";',
      lines(
        'const COPILOT_API_VERSION = "2026-06-01";',
        'const PLAYER_ONE_OAUTH_REFRESH_FAILURE = Symbol.for("player-one.pi-oauth-refresh-failure.v1");',
        "function tagOAuthRefreshFailure(error, metadata) {",
        "    const tagged = error instanceof Error ? error : new Error(String(error));",
        "    if (!tagged[PLAYER_ONE_OAUTH_REFRESH_FAILURE]) {",
        "        tagged[PLAYER_ONE_OAUTH_REFRESH_FAILURE] = metadata;",
        "    }",
        "    return tagged;",
        "}",
      ),
    ],
    [
      lines(
        "    const raw = await fetchJson(`${baseUrl}/models`, {",
        "        headers: {",
        '            Accept: "application/json",',
        "            Authorization: `Bearer ${copilotToken}`,",
        "            ...COPILOT_HEADERS,",
        '            "X-GitHub-Api-Version": COPILOT_API_VERSION,',
        "        },",
        "        signal: AbortSignal.timeout(5000),",
        "    });",
      ),
      lines(
        "    const raw = await fetchJson(`${baseUrl}/models`, {",
        "        headers: {",
        '            Accept: "application/json",',
        "            Authorization: `Bearer ${copilotToken}`,",
        "            ...COPILOT_HEADERS,",
        '            "X-GitHub-Api-Version": COPILOT_API_VERSION,',
        "        },",
        "        signal: AbortSignal.timeout(5000),",
        '    }, "post_exchange");',
      ),
    ],
    [
      lines(
        "async function fetchJson(url, init) {",
        "    const response = await fetch(url, init);",
        "    if (!response.ok) {",
        "        const text = await response.text();",
        "        throw new Error(`${response.status} ${response.statusText}: ${text}`);",
        "    }",
        "    return response.json();",
        "}",
      ),
      lines(
        "async function fetchJson(url, init, refreshStage) {",
        "    try {",
        "        const response = await fetch(url, init);",
        "        if (!response.ok) {",
        "            const text = await response.text();",
        "            const error = new Error(`${response.status} ${response.statusText}: ${text}`);",
        "            if (!refreshStage) {",
        "                throw error;",
        "            }",
        "            throw tagOAuthRefreshFailure(error, {",
        "                stage: refreshStage,",
        '                response: refreshStage === "credential_exchange" && response.status === 401',
        '                    ? "credential_rejected"',
        '                    : "rejected",',
        "                status: response.status,",
        "            });",
        "        }",
        "        try {",
        "            return await response.json();",
        "        }",
        "        catch (error) {",
        "            if (refreshStage) {",
        "                throw tagOAuthRefreshFailure(error, {",
        "                    stage: refreshStage,",
        '                    response: "invalid_success",',
        "                    status: response.status,",
        "                });",
        "            }",
        "            throw error;",
        "        }",
        "    }",
        "    catch (error) {",
        "        if (refreshStage) {",
        '            throw tagOAuthRefreshFailure(error, { stage: refreshStage, response: "none" });',
        "        }",
        "        throw error;",
        "    }",
        "}",
      ),
    ],
    [
      lines(
        "    const raw = await fetchJson(urls.copilotTokenUrl, {",
        "        headers: {",
        '            Accept: "application/json",',
        "            Authorization: `Bearer ${refreshToken}`,",
        "            ...COPILOT_HEADERS,",
        "        },",
        "    });",
      ),
      lines(
        "    const raw = await fetchJson(urls.copilotTokenUrl, {",
        "        headers: {",
        '            Accept: "application/json",',
        "            Authorization: `Bearer ${refreshToken}`,",
        "            ...COPILOT_HEADERS,",
        "        },",
        '    }, "credential_exchange");',
      ),
    ],
  ],
});

applyPatch({
  label: "Radius OAuth refresh stages",
  targets: piAiTargets("dist/auth/oauth/radius.js"),
  sentinel: "/* patched: Radius OAuth refresh stages */",
  replacements: [
    [
      'const LOGIN_METHOD_DEVICE_CODE = "device-code";',
      lines(
        'const LOGIN_METHOD_DEVICE_CODE = "device-code";',
        'const PLAYER_ONE_OAUTH_REFRESH_FAILURE = Symbol.for("player-one.pi-oauth-refresh-failure.v1");',
        "const TERMINAL_REFRESH_ERROR_CODES = new Set([",
        '    "invalid_grant",',
        '    "invalid_refresh_token",',
        '    "refresh_token_expired",',
        '    "refresh_token_invalidated",',
        '    "refresh_token_reused",',
        '    "refresh_token_revoked",',
        '    "token_expired",',
        "]);",
        "function tagOAuthRefreshFailure(error, metadata) {",
        "    const tagged = error instanceof Error ? error : new Error(String(error));",
        "    if (!tagged[PLAYER_ONE_OAUTH_REFRESH_FAILURE]) {",
        "        tagged[PLAYER_ONE_OAUTH_REFRESH_FAILURE] = metadata;",
        "    }",
        "    return tagged;",
        "}",
        "function rejectedOAuthRefreshResponse(oauthError) {",
        "    return TERMINAL_REFRESH_ERROR_CODES.has(oauthError)",
        '        ? "credential_rejected"',
        '        : "rejected";',
        "}",
      ),
    ],
    [
      lines(
        "async function loadRadiusOAuthConfig(gateway) {",
        '    const response = await fetch(new URL("/v1/oauth", gateway), {',
        '        headers: { accept: "application/json" },',
        "    });",
        "    if (!response.ok) {",
        "        throw new Error(`Could not load Radius OAuth config from ${gateway}: ${response.status} ${await response.text()}`);",
        "    }",
        "    return (await response.json());",
        "}",
      ),
      lines(
        "async function loadRadiusOAuthConfig(gateway) {",
        "    let response;",
        "    try {",
        '        response = await fetch(new URL("/v1/oauth", gateway), {',
        '            headers: { accept: "application/json" },',
        "        });",
        "    }",
        "    catch (error) {",
        '        throw tagOAuthRefreshFailure(error, { stage: "pre_exchange", response: "none" });',
        "    }",
        "    if (!response.ok) {",
        "        throw tagOAuthRefreshFailure(",
        "            new Error(`Could not load Radius OAuth config from ${gateway}: ${response.status} ${await response.text()}`),",
        '            { stage: "pre_exchange", response: "rejected", status: response.status },',
        "        );",
        "    }",
        "    try {",
        "        return await response.json();",
        "    }",
        "    catch (error) {",
        "        throw tagOAuthRefreshFailure(error, {",
        '            stage: "pre_exchange",',
        '            response: "invalid_success",',
        "            status: response.status,",
        "        });",
        "    }",
        "}",
      ),
    ],
    [
      lines(
        "async function requestOAuthToken(oauth, body, signal) {",
        "    let response;",
        "    try {",
        "        response = await fetch(oauth.tokenEndpoint, {",
        '            method: "POST",',
        '            headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },',
        "            body,",
        "            signal,",
        "        });",
        "    }",
        "    catch (error) {",
        "        if (signal?.aborted) {",
        '            throw new Error("Login cancelled");',
        "        }",
        "        throw error;",
        "    }",
        "    if (!response.ok) {",
        '        throw await readOAuthResponseError(response, "Radius OAuth token request failed");',
        "    }",
        "    const data = (await response.json());",
        "    return {",
        '        type: "oauth",',
        "        access: data.access_token,",
        "        refresh: data.refresh_token,",
        "        expires: Date.now() + data.expires_in * 1000 - TOKEN_EXPIRY_SKEW_MS,",
        "        scope: data.scope,",
        "    };",
        "}",
      ),
      lines(
        "async function requestOAuthToken(oauth, body, signal) {",
        "    let response;",
        "    try {",
        "        response = await fetch(oauth.tokenEndpoint, {",
        '            method: "POST",',
        '            headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },',
        "            body,",
        "            signal,",
        "        });",
        "    }",
        "    catch (error) {",
        '        const failure = signal?.aborted ? new Error("Login cancelled") : error;',
        "        throw tagOAuthRefreshFailure(failure, {",
        '            stage: "credential_exchange",',
        '            response: "none",',
        "        });",
        "    }",
        "    if (!response.ok) {",
        '        const error = await readOAuthResponseError(response, "Radius OAuth token request failed");',
        "        throw tagOAuthRefreshFailure(error, {",
        '            stage: "credential_exchange",',
        "            response: rejectedOAuthRefreshResponse(error.oauthError),",
        "            status: response.status,",
        "        });",
        "    }",
        "    let data;",
        "    try {",
        "        data = await response.json();",
        "    }",
        "    catch (error) {",
        "        throw tagOAuthRefreshFailure(error, {",
        '            stage: "credential_exchange",',
        '            response: "invalid_success",',
        "            status: response.status,",
        "        });",
        "    }",
        "    return {",
        '        type: "oauth",',
        "        access: data.access_token,",
        "        refresh: data.refresh_token,",
        "        expires: Date.now() + data.expires_in * 1000 - TOKEN_EXPIRY_SKEW_MS,",
        "        scope: data.scope,",
        "    };",
        "}",
      ),
    ],
  ],
});

applyPatch({
  label: "Kimi OAuth refresh response evidence",
  targets: piAiTargets("dist/auth/oauth/kimi-coding.js"),
  sentinel: "/* patched: Kimi OAuth refresh response evidence */",
  replacements: [
    [
      "const REFRESH_MAX_RETRIES = 3;",
      lines(
        "const REFRESH_MAX_RETRIES = 3;",
        'const PLAYER_ONE_OAUTH_REFRESH_FAILURE = Symbol.for("player-one.pi-oauth-refresh-failure.v1");',
        "const TERMINAL_REFRESH_ERROR_CODES = new Set([",
        '    "invalid_grant",',
        '    "invalid_refresh_token",',
        '    "refresh_token_expired",',
        '    "refresh_token_invalidated",',
        '    "refresh_token_reused",',
        '    "refresh_token_revoked",',
        '    "token_expired",',
        "]);",
        "function tagOAuthRefreshFailure(error, metadata) {",
        "    const tagged = error instanceof Error ? error : new Error(String(error));",
        "    if (!tagged[PLAYER_ONE_OAUTH_REFRESH_FAILURE]) {",
        "        tagged[PLAYER_ONE_OAUTH_REFRESH_FAILURE] = metadata;",
        "    }",
        "    return tagged;",
        "}",
      ),
    ],
    [
      lines(
        "async function refreshToken(oauthHost, refreshTokenValue, signal) {",
        "    let lastError;",
        "    for (let attempt = 0; attempt <= REFRESH_MAX_RETRIES; attempt++) {",
        "        if (attempt > 0) {",
        "            await sleep(1000 * 2 ** (attempt - 1));",
        "        }",
        "        if (signal?.aborted) {",
        '            throw new Error("Kimi Code token refresh aborted");',
        "        }",
        "        let response;",
        "        try {",
        "            response = await fetch(`${oauthHost}/api/oauth/token`, {",
        '                method: "POST",',
        "                headers: {",
        '                    "Content-Type": "application/x-www-form-urlencoded",',
        '                    Accept: "application/json",',
        "                },",
        "                body: formUrlEncode({",
        "                    client_id: CLIENT_ID,",
        '                    grant_type: "refresh_token",',
        "                    refresh_token: refreshTokenValue,", // secret-scan-ok: generated runtime reference
        "                }),",
        "                signal: requestSignal(signal),",
        "            });",
        "        }",
        "        catch (error) {",
        "            lastError = error instanceof Error ? error : new Error(String(error));",
        "            continue;",
        "        }",
        "        const json = await readJson(response);",
        "        if (response.ok) {",
        '            return parseTokenResponse(json, "refresh");',
        "        }",
        "        // Unauthorized: the stored credential is dead; Models clears it and prompts re-login.",
        '        if (response.status === 401 || response.status === 403 || json?.error === "invalid_grant") {',
        '            const description = typeof json?.error_description === "string" ? `: ${json.error_description}` : "";',
        "            throw new Error(`Kimi Code token refresh unauthorized (status ${response.status})${description}`);",
        "        }",
        "        if (isRetryableRefreshFailure(response) && attempt < REFRESH_MAX_RETRIES) {",
        "            lastError = new Error(`Kimi Code token refresh failed with status ${response.status}`);",
        "            continue;",
        "        }",
        "        const text = JSON.stringify(json);",
        '        throw new Error(`Kimi Code token refresh failed with status ${response.status}${text ? `: ${text}` : ""}`);',
        "    }",
        '    throw lastError ?? new Error("Kimi Code token refresh failed");',
        "}",
      ),
      lines(
        "async function refreshToken(oauthHost, refreshTokenValue, signal) {",
        "    let lastError;",
        "    for (let attempt = 0; attempt <= REFRESH_MAX_RETRIES; attempt++) {",
        "        if (attempt > 0) {",
        "            await sleep(1000 * 2 ** (attempt - 1));",
        "        }",
        "        if (signal?.aborted) {",
        '            throw tagOAuthRefreshFailure(new Error("Kimi Code token refresh aborted"), {',
        '                stage: "credential_exchange",',
        '                response: "none",',
        "            });",
        "        }",
        "        let response;",
        "        try {",
        "            response = await fetch(`${oauthHost}/api/oauth/token`, {",
        '                method: "POST",',
        "                headers: {",
        '                    "Content-Type": "application/x-www-form-urlencoded",',
        '                    Accept: "application/json",',
        "                },",
        "                body: formUrlEncode({",
        "                    client_id: CLIENT_ID,",
        '                    grant_type: "refresh_token",',
        "                    refresh_token: refreshTokenValue,", // secret-scan-ok: generated runtime reference
        "                }),",
        "                signal: requestSignal(signal),",
        "            });",
        "        }",
        "        catch (error) {",
        "            lastError = tagOAuthRefreshFailure(error, {",
        '                stage: "credential_exchange",',
        '                response: "none",',
        "            });",
        "            continue;",
        "        }",
        "        const json = await readJson(response);",
        "        if (response.ok) {",
        "            try {",
        '                return parseTokenResponse(json, "refresh");',
        "            }",
        "            catch (error) {",
        "                throw tagOAuthRefreshFailure(error, {",
        '                    stage: "credential_exchange",',
        '                    response: "invalid_success",',
        "                    status: response.status,",
        "                });",
        "            }",
        "        }",
        '        const oauthError = typeof json?.error === "string" ? json.error : undefined;',
        "        const credentialRejected =",
        "            response.status === 401 || TERMINAL_REFRESH_ERROR_CODES.has(oauthError);",
        "        if (credentialRejected) {",
        '            const description = typeof json?.error_description === "string" ? `: ${json.error_description}` : "";',
        "            throw tagOAuthRefreshFailure(",
        "                new Error(`Kimi Code token refresh unauthorized (status ${response.status})${description}`),",
        "                {",
        '                    stage: "credential_exchange",',
        '                    response: "credential_rejected",',
        "                    status: response.status,",
        "                },",
        "            );",
        "        }",
        "        const failure = tagOAuthRefreshFailure(",
        "            new Error(`Kimi Code token refresh failed with status ${response.status}`),",
        "            {",
        '                stage: "credential_exchange",',
        '                response: "rejected",',
        "                status: response.status,",
        "            },",
        "        );",
        "        if (isRetryableRefreshFailure(response) && attempt < REFRESH_MAX_RETRIES) {",
        "            lastError = failure;",
        "            continue;",
        "        }",
        "        throw failure;",
        "    }",
        '    throw lastError ?? new Error("Kimi Code token refresh failed");',
        "}",
      ),
    ],
  ],
});

/**
 * Fail the install when a patch did not land.
 *
 * Per label, every present copy must reach `applied` or `already` -- a nested
 * duplicate that missed is as broken as the top-level one, because module
 * resolution picks the nearest copy. Grouped labels are alternatives sharing
 * one sentinel, so the group passes when any member landed and the others are
 * free to match nothing.
 */
function verifyOutcomes() {
  const byLabel = new Map();
  for (const outcome of patchOutcomes) {
    const entry = byLabel.get(outcome.label) ?? {
      label: outcome.label,
      group: outcome.group,
      statuses: [],
      detail: outcome.detail,
    };
    entry.statuses.push(outcome.status);
    byLabel.set(outcome.label, entry);
  }

  const labelState = (entry) => {
    if (entry.statuses.every((s) => s === "applied" || s === "already")) {
      return "ok";
    }
    if (entry.statuses.every((s) => s === "all-missing")) {
      return "all-missing";
    }
    if (entry.statuses.every((s) => s === "no-target")) {
      return "no-target";
    }
    return "broken";
  };

  const failures = [];
  const groups = new Map();
  for (const entry of byLabel.values()) {
    const state = labelState(entry);
    if (entry.group) {
      const members = groups.get(entry.group) ?? [];
      members.push({ ...entry, state });
      groups.set(entry.group, members);
      continue;
    }
    if (state !== "ok") {
      failures.push(`${entry.label}: ${state} (${entry.detail})`);
    }
  }
  for (const [group, members] of groups) {
    if (!members.some((member) => member.state === "ok")) {
      failures.push(`${group}: no alternative landed (${members.map((m) => `${m.label}=${m.state}`).join(", ")})`);
    }
  }

  if (failures.length === 0) {
    console.log(`patch-pi-ai: all ${byLabel.size} patches verified`);
    return;
  }

  const summary = [
    "patch-pi-ai: FAILED -- these patches did not land:",
    ...failures.map((line) => `  - ${line}`),
    "",
    "The pi packages are pinned to exact versions, so this is drift, not an upgrade.",
    "The OAuth patches carry the refresh-rejection evidence the gateway classifies",
    "terminal credential failures with; without them every rejection reads as",
    "transient and retries forever. Rewrite the patch against the new dist.",
    "",
    "Set PLAYER_ONE_PI_PATCH_ALLOW_DRIFT=1 to bypass while deliberately moving pi versions.",
  ].join("\n");

  if (process.env.PLAYER_ONE_PI_PATCH_ALLOW_DRIFT === "1") {
    console.warn(`${summary}\n\nPLAYER_ONE_PI_PATCH_ALLOW_DRIFT=1 set -- continuing anyway.`);
    return;
  }
  console.error(summary);
  process.exit(1);
}

verifyOutcomes();
