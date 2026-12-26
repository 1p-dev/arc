#!/usr/bin/env node
/**
 * Post-install patches for pi-ai's dist files. Runs from this package's
 * postinstall hook, so the patches apply wherever the package is installed
 * (dev checkouts and production npm installs alike).
 *
 * Six patches, all product behaviour: the emptied builtin catalogue, the
 * Anthropic cache diagnostics, inline Anthropic tool arguments, the Anthropic
 * safety-stop messages, the Codex session header and tool arguments that may be
 * null. Each is explained where it is applied.
 *
 * Nothing here carries OAuth refresh evidence any more (#14). Whether a failed
 * refresh is terminal used to be decided from tagged errors this script
 * string-patched into pi's OAuth adapters; the runtime now makes every refresh
 * exchange itself and reads the evidence off its own response
 * (src/agents/provider-oauth-refresh.ts), and pi's own refresh is refused for
 * those providers (src/agents/pi-oauth-refresh-guard.ts). Do not patch pi's
 * OAuth modules again: a pi bump would once more decide whether a dead
 * credential is ever noticed. check-pi-patch-pins.test.ts pins that.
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
 * the behaviour the patch exists to provide, and a patch that only warns is
 * invisible: postinstall still exits 0 and the behaviour is quietly gone. The
 * retired `oauth URLs` patch sat in exactly that state -- its target file moved
 * in 0.82.0, so it skipped on every install for as long as anyone had been
 * running it.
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

// pi-ai checks a tool call's arguments with typebox's compiled validator. In the
// pinned typebox 1.1.38 that validator tests a field's items, required keys or
// lengths without first asking whether the value is of that type, whenever the
// field's `type` is a list. So null for `type: ["array", "null"]` with `items`
// threw "Cannot read properties of null (reading 'every')" and the call was
// refused, though its schema allows null: an agent could not clear a list.
// Typebox's own uncompiled check asks first, so it decides when the compiled one
// throws, and only then: it accepts some values the compiled one rightly refuses
// (`not` beside `unevaluatedProperties`), so an answer the compiled check gives
// always stands. Typebox 1.4.12 compiles these correctly; drop this once pi-ai
// pins a version that does.
applyPatch({
  label: "tool arguments that may be null",
  targets: piAiTargets("dist/utils/validation.js"),
  sentinel: "/* patched: tool arguments that may be null */",
  replacements: [
    [
      "    const validator = Compile(schema);\n",
      "    const validator = Compile(schema);\n" +
        "    // Player One: the compiled check throws on null for a field typed as a list of types; the uncompiled one decides then.\n" +
        "    const compiledCheck = validator.Check.bind(validator);\n" +
        "    validator.Check = (value) => {\n" +
        "        try {\n" +
        "            return compiledCheck(value);\n" +
        "        }\n" +
        "        catch {\n" +
        "            return Value.Check(schema, value);\n" +
        "        }\n" +
        "    };\n",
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
    "Rewrite the patch against the new dist.",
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
