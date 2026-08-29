/**
 * Chunk 14 (site admin / platform) pin: the operator scope every gateway RPC
 * this chunk owns resolves to, and the `hello` advertisement that carries the
 * names to clients.
 *
 * Why a scope pin exists at all. A plugin-registered method is NOT in
 * `METHOD_SCOPE_GROUPS`, so `authorizeOperatorScopesForMethod` falls to the
 * WRITE default (engram/events/2026/06/10.md, /06/14.md). A method that becomes
 * a CORE handler must be classified explicitly, because `method-scopes.test.ts`
 * fails on an unclassified `coreGatewayHandlers` key. Those two facts pull in
 * opposite directions during a migration: the safe landing is an explicit
 * WRITE_SCOPE row that resolves to exactly what the default resolved to. This
 * file is the ratchet -- it fails if any of the 28 names changes what it asks
 * for, whichever side of the move it sits on.
 *
 * The `update.*` rows are the prefix rule (`ADMIN_METHOD_PREFIXES`), not listed
 * names, so they are pinned as the prefix's answer rather than as a table entry.
 */
import { describe, expect, it } from "vitest";

import {
  authorizeOperatorScopesForMethod,
  isGatewayMethodClassified,
  resolveRequiredOperatorScopeForMethod,
} from "../../easyclaw/src/gateway/method-scopes.js";
import { listGatewayMethods } from "../../easyclaw/src/gateway/server-methods-list.js";

/** Every gateway RPC name in chunk 14's scope, with the scope it resolves to today. */
const CHUNK_14_METHOD_SCOPES = {
  // rpc/admin.ts -- listed in WRITE_SCOPE since chunk 14 made them core
  // handlers; the WRITE default is what they resolved to before.
  "gateway.restart": "operator.write",
  "agent-tags.list": "operator.write",
  "agent-tags.get": "operator.write",
  "agent-tags.set": "operator.write",
  "agent-tags.reorder": "operator.write",
  "agent-tags.bulk": "operator.write",
  // rpc/surface.ts -- listed in WRITE_SCOPE since chunk 14 made it a core handler.
  "surface.presence": "operator.write",
  // rpc/todo.ts -- listed in WRITE_SCOPE since chunk 14 made it a core handler.
  "todo.get": "operator.write",
  // rpc/debug.ts -- the ONLY chunk-14 family already classified by name, and
  // deliberately split: the reads answer a question, the three below write a
  // file or mutate process-wide inspector state (#269).
  "debug.eventloop": "operator.read",
  "debug.meminfo": "operator.read",
  "debug.forge_search": "operator.read",
  "debug.session.list": "operator.read",
  "debug.session.read": "operator.read",
  "debug.session.tokenUsage": "operator.read",
  "debug.heapsnapshot": "operator.write",
  "debug.profile.start": "operator.write",
  "debug.profile.stop": "operator.write",
  // rpc/status.ts
  "health.ready": "operator.write",
  "onboarding.status": "operator.write",
  "onboarding.kickoff": "operator.write",
  "update.status": "operator.admin",
  "update.clear": "operator.admin",
  "update.skip": "operator.admin",
  "update.dev.preview": "operator.admin",
  // rpc/observe.ts -- listed in WRITE_SCOPE since chunk 14 made them core handlers.
  "observe.sessions.list": "operator.write",
  "observe.session.get": "operator.write",
  // site-settings.ts -- listed in WRITE_SCOPE since chunk 14 made them core handlers.
  "site.settings.get": "operator.write",
  "site.settings.set": "operator.write",
} as const satisfies Record<string, "operator.read" | "operator.write" | "operator.admin">;

type ChunkMethod = keyof typeof CHUNK_14_METHOD_SCOPES;

const METHOD_NAMES = Object.keys(CHUNK_14_METHOD_SCOPES) as ChunkMethod[];

describe("chunk 14 gateway RPC scopes", () => {
  it("covers all 28 methods the chunk registers", () => {
    expect(METHOD_NAMES).toHaveLength(28);
  });

  it.each(METHOD_NAMES)("%s answers the same scope question", (method) => {
    const expected = CHUNK_14_METHOD_SCOPES[method];
    // A caller holding exactly the required scope is allowed.
    expect(authorizeOperatorScopesForMethod(method, [expected])).toEqual({ allowed: true });
    // A caller holding none of it is refused, naming the scope it is short of.
    expect(authorizeOperatorScopesForMethod(method, [])).toEqual({
      allowed: false,
      missingScope: expected,
    });
    // operator.admin is the master key everywhere.
    expect(authorizeOperatorScopesForMethod(method, ["operator.admin"])).toEqual({ allowed: true });
  });

  it("keeps the read/write split inside the debug family", () => {
    // A read-only operator client (the shared-token CLI path grants none of
    // these, which is why the split matters for the UI, not the CLI).
    for (const method of [
      "debug.eventloop",
      "debug.meminfo",
      "debug.forge_search",
      "debug.session.list",
      "debug.session.read",
      "debug.session.tokenUsage",
    ] as const) {
      expect(authorizeOperatorScopesForMethod(method, ["operator.read"])).toEqual({
        allowed: true,
      });
    }
    for (const method of [
      "debug.heapsnapshot",
      "debug.profile.start",
      "debug.profile.stop",
    ] as const) {
      expect(authorizeOperatorScopesForMethod(method, ["operator.read"])).toEqual({
        allowed: false,
        missingScope: "operator.write",
      });
    }
  });

  it("gates the whole update family on admin through the prefix rule", () => {
    for (const method of [
      "update.status",
      "update.clear",
      "update.skip",
      "update.dev.preview",
    ] as const) {
      // Not a listed name -- the answer comes from ADMIN_METHOD_PREFIXES, so a
      // write-scoped operator is refused.
      expect(authorizeOperatorScopesForMethod(method, ["operator.write"])).toEqual({
        allowed: false,
        missingScope: "operator.admin",
      });
      expect(resolveRequiredOperatorScopeForMethod(method)).toBe("operator.admin");
    }
  });

  it("records which of the 28 are classified by name today", () => {
    // The debug family and the update prefix are classified; the rest resolve
    // to the WRITE default and report as unclassified. When a name moves to a
    // core handler it MUST become classified, so this list only ever shrinks.
    const unclassified = METHOD_NAMES.filter((method) => !isGatewayMethodClassified(method));
    expect(unclassified).toEqual([
      "health.ready",
      "onboarding.status",
      "onboarding.kickoff",
    ]);
  });
});

describe("chunk 14 methods in the gateway hello advertisement", () => {
  // `listGatewayMethods()` derives the advertised set from the registered
  // handlers, so a chunk-14 method is in the frame once it is a core handler
  // and stays out while the plugin still registers it. The exact set lives in
  // `easyclaw/src/gateway/server-methods-list.test.ts`; this only checks the
  // half of it this chunk owns.
  const MOVED_IN_CHUNK_14 = [
    "gateway.restart",
    "agent-tags.list",
    "agent-tags.get",
    "agent-tags.set",
    "agent-tags.reorder",
    "agent-tags.bulk",
    "surface.presence",
    "todo.get",
    "observe.sessions.list",
    "observe.session.get",
    "site.settings.get",
    "site.settings.set",
    "debug.eventloop",
    "debug.forge_search",
    "debug.heapsnapshot",
    "debug.meminfo",
    "debug.profile.start",
    "debug.profile.stop",
    "debug.session.list",
    "debug.session.read",
    "debug.session.tokenUsage",
  ] as const;

  it("advertises every method the chunk has moved to a core handler", () => {
    const advertised = new Set(listGatewayMethods());
    expect(MOVED_IN_CHUNK_14.filter((method) => !advertised.has(method))).toEqual([]);
  });

  it("still leaves the ones the plugin registers to the plugin", () => {
    // The plugin's own registrations reach the frame at runtime, through
    // `loadGatewayPlugins`, not through this list.
    const advertised = new Set(listGatewayMethods());
    const moved = new Set<string>(MOVED_IN_CHUNK_14);
    const present = METHOD_NAMES.filter((method) => !moved.has(method) && advertised.has(method));
    expect(present).toEqual([]);
  });
});
