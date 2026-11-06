/**
 * The MCP memory surface (private-repo/1p/plans/easy-mcp/PLAN.md, decision 1 and lane 3).
 *
 * A harness key with `mcp.memory` reaches Player One's memory through two tools and
 * two RPCs, and reaches Fold only through Player One: one search per Memory Space,
 * never Fold's own admin surface (projects, reindex, pause, memories,
 * providers) and never `FoldClient.readFile`, whose path goes into the URL
 * unencoded. A space is always a Memory Space slug; a Fold project that no
 * Memory Space stands behind, a raw Fold project id or slug, and an unknown
 * slug are all refused before any Fold call. A read goes through the jail
 * boundary the sandbox read uses, so `..`, an absolute path, a symlink out of
 * the root and another space's file all answer "not found".
 *
 * The tools run against a fake `McpToolContext` whose `call` drives the REAL
 * `memory_systems.*` handlers, the REAL context_search fan-out and the REAL
 * FoldClient class. Only `getClientForSource` is doubled, to hand back a
 * client, and every method on `FoldClient.prototype` is spied on, so any Fold
 * call other than `search` is caught whichever path makes it. A refusal is
 * read back the way lane 1's `call` reads one (`resolveGatewayErrorShape`,
 * an MCP code passes through, anything else is `unavailable`), which is the
 * cross-lane contract recorded in private-repo/1p/plans/easy-mcp/details/build-log.md.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const contextSourceMocks = vi.hoisted(() => ({ getClientForSource: vi.fn() }));

vi.mock("../../runtime/src/context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/context-sources/service.js")>()),
  getClientForSource: contextSourceMocks.getClientForSource,
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({ run: async () => ({}), close: async () => undefined }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { upsertSource } from "../../runtime/src/context-sources/service.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import type { ApiKeyCaller } from "../../runtime/src/gateway/api-key-caller.js";
import { resolveGatewayErrorShape } from "../../runtime/src/gateway/protocol/schema/error-codes.js";
import { memorySystemsHandlers } from "../../runtime/src/gateway/server-methods/memory-systems.js";
import { FoldClient } from "../../runtime/src/knowledge/fold-client.js";
import {
  McpToolError,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolErrorCode,
} from "../../runtime/src/mcp-server/tool-definition.js";
import { MCP_TOOLS } from "../../runtime/src/mcp-server/tools/index.js";

const RESEARCH_PROJECT_ID = "0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a01";
const OPS_PROJECT_ID = "0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a02";
const STRAY_PROJECT_ID = "0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a03";

const MCP_ERROR_CODES: readonly McpToolErrorCode[] = ["missing_scope", "not_found", "invalid_argument", "unavailable"];

let directory: string;
/** Every FoldClient method, spied; `search` answers, anything else throws. */
let foldSpies: Map<string, MockInstance>;
/** The project each `search` asked for, in order. */
let searchedProjects: string[];

const memoryTools = (): McpToolDefinition[] => MCP_TOOLS.filter((tool) => tool.scope === "mcp.memory");

function tool(name: string): McpToolDefinition {
  const found = memoryTools().find((candidate) => candidate.name === name);
  if (!found) {
    throw new Error(`no memory tool named ${name}`);
  }
  return found;
}

/** A harness context with only `mcp.memory`, calling the real handlers. */
function harness(): McpToolContext & { methodsCalled: string[] } {
  const allowedMethods = new Set(memoryTools().flatMap((candidate) => candidate.methods));
  const caller: ApiKeyCaller = {
    keyId: "ak_surface",
    contactId: "c-surface",
    displayName: "Surface test harness",
    scopes: ["mcp.memory"],
    allowedMethods,
  };
  const methodsCalled: string[] = [];
  return {
    caller,
    methodsCalled,
    async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
      methodsCalled.push(method);
      if (!allowedMethods.has(method)) {
        throw new McpToolError("missing_scope", `${method} is not reachable with mcp.memory`);
      }
      const handler = memorySystemsHandlers[method];
      if (!handler) {
        throw new Error(`${method} is not a memory_systems handler`);
      }
      let answer: { ok: boolean; payload: unknown; error?: { code?: string; message?: string } } | undefined;
      await handler({
        params,
        respond(ok: boolean, payload?: unknown, error?: { code?: string; message?: string }) {
          answer = { ok, payload, error };
        },
      } as never);
      if (!answer) {
        throw new Error(`${method} did not respond`);
      }
      if (!answer.ok) {
        const shape = resolveGatewayErrorShape(answer.error, answer.payload);
        const code = MCP_ERROR_CODES.includes(shape.code as McpToolErrorCode)
          ? (shape.code as McpToolErrorCode)
          : shape.code === "INVALID_REQUEST"
            ? "invalid_argument"
            : "unavailable";
        throw new McpToolError(code, shape.message ?? "refused");
      }
      return answer.payload as T;
    },
  };
}

/** Validates the arguments against the tool's schema, field by field as the
 *  server's object schema does, then runs it. */
async function run(ctx: McpToolContext, name: string, args: Record<string, unknown>) {
  const definition = tool(name);
  const parsed: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(definition.inputSchema)) {
    // The shape's type is zod's core schema; the values are classic schemas.
    const value = (schema as unknown as { parse(input: unknown): unknown }).parse(args[key]);
    if (value !== undefined) {
      parsed[key] = value;
    }
  }
  return await definition.run(ctx, parsed);
}

async function refusal(promise: Promise<unknown>): Promise<McpToolError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof McpToolError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected the tool to refuse");
}

/** A Memory Space with a Fold binding, its source, and its indexed root on disk. */
function seedSpace(slug: string, fold: { project: string; projectId: string }): string {
  const systemRoot = join(directory, "spaces", slug);
  const indexedRoot = join(systemRoot, "memory");
  mkdirSync(join(indexedRoot, "inbox"), { recursive: true });
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at,
      space_kind, owner_agent_id
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?, 'shared', NULL)`)
    .run(
      slug,
      directory,
      systemRoot,
      JSON.stringify({ audience: "internal", owners: [], agents: {} }),
      fold.project,
      fold.projectId,
      now,
      now,
    );
  upsertSource({
    id: `fold:${fold.project}`,
    type: "fold",
    name: fold.project,
    config: { slug: fold.project, projectId: fold.projectId },
  });
  return indexedRoot;
}

function foldHit(filePath: string, lineStart: number, lineEnd: number, score: number, content: string) {
  return {
    id: `${filePath}:${lineStart}`,
    title: filePath,
    content,
    snippet: content,
    score,
    combined_score: score,
    metadata: { file_path: filePath },
    created_at: new Date().toISOString(),
    line_start: lineStart,
    line_end: lineEnd,
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mcp-memory-surface-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));

  const research = seedSpace("research", { project: "research-fold", projectId: RESEARCH_PROJECT_ID });
  mkdirSync(join(research, "decisions"), { recursive: true });
  writeFileSync(
    join(research, "decisions", "pricing.md"),
    "# Pricing\nWe charge per seat.\nAnnual plans get two months free.\nReviewed quarterly.\n",
  );
  const ops = seedSpace("ops", { project: "ops-fold", projectId: OPS_PROJECT_ID });
  writeFileSync(join(ops, "runbook.md"), "# Runbook\nRestart the gateway last.\n");
  // A Fold project indexed for something that is not a Memory Space.
  upsertSource({
    id: "fold:stray-repo",
    type: "fold",
    name: "stray-repo",
    config: { slug: "stray-repo", projectId: STRAY_PROJECT_ID },
  });
  // Outside every root: what an escape would reach.
  mkdirSync(join(directory, "outside"), { recursive: true });
  writeFileSync(join(directory, "outside", "secret.md"), "HOST SECRET\n");
  symlinkSync(join(directory, "outside", "secret.md"), join(research, "leak.md"));

  contextSourceMocks.getClientForSource
    .mockReset()
    .mockImplementation(async () => new FoldClient("http://127.0.0.1:9", "surface-token"));

  searchedProjects = [];
  foldSpies = new Map();
  for (const name of Object.getOwnPropertyNames(FoldClient.prototype)) {
    const descriptor = Object.getOwnPropertyDescriptor(FoldClient.prototype, name);
    if (name === "constructor" || typeof descriptor?.value !== "function") {
      continue;
    }
    const prototype = FoldClient.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const spy: MockInstance = vi.spyOn(prototype, name);
    if (name === "search") {
      spy.mockImplementation(async (project: string) => {
        searchedProjects.push(project);
        if (project === RESEARCH_PROJECT_ID) {
          return { query: "q", results: [foldHit("decisions/pricing.md", 2, 3, 0.82, "We charge per seat.")] };
        }
        if (project === OPS_PROJECT_ID) {
          return { query: "q", results: [foldHit("runbook.md", 1, 2, 0.41, "Restart the gateway last.")] };
        }
        return { query: "q", results: [foldHit("stray.md", 1, 1, 0.99, "from a project with no space")] };
      });
    } else {
      spy.mockImplementation(async () => {
        throw new Error(`FoldClient.${name} must not be reachable from the MCP memory surface`);
      });
    }
    foldSpies.set(name, spy);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** Every FoldClient method some call reached. */
function foldMethodsCalled(): string[] {
  return [...foldSpies].filter(([, spy]) => spy.mock.calls.length > 0).map(([name]) => name);
}

describe("the mcp.memory scope", () => {
  it("opens exactly memory_search and memory_read, onto exactly the two memory RPCs", () => {
    expect(memoryTools().map((candidate) => candidate.name)).toEqual(["memory_search", "memory_read"]);
    // `methods` is the key's allowlist, so this is everything a memory key can
    // reach on the gateway: no Fold admin RPC, no memory_systems write.
    expect(memoryTools().flatMap((candidate) => candidate.methods).toSorted()).toEqual([
      "memory_systems.context_search",
      "memory_systems.read_file",
    ]);
  });
});

describe("memory_search", () => {
  it("searches every Memory Space and nothing else, best hit first, each with a readable ref", async () => {
    const ctx = harness();
    const result = await run(ctx, "memory_search", { query: "how do we price seats" });

    // The stray project has a Fold source but no Memory Space: never asked.
    expect(searchedProjects.toSorted()).toEqual([OPS_PROJECT_ID, RESEARCH_PROJECT_ID].toSorted());
    expect(result.structured?.hits).toEqual([
      {
        ref: "research:decisions/pricing.md#L2-3",
        space: "research",
        path: "decisions/pricing.md",
        lines: "2-3",
        score: 0.82,
        snippet: "We charge per seat.",
      },
      {
        ref: "ops:runbook.md#L1-2",
        space: "ops",
        path: "runbook.md",
        lines: "1-2",
        score: 0.41,
        snippet: "Restart the gateway last.",
      },
    ]);
    expect(result.text).toContain("1. research:decisions/pricing.md#L2-3");
    // No host path reaches the harness: every path is relative to its space.
    expect(JSON.stringify(result)).not.toContain(directory);
    expect(foldMethodsCalled()).toEqual(["search"]);
  });

  it("searches one space when it is named", async () => {
    const result = await run(harness(), "memory_search", { query: "restart order", space: "ops" });

    expect(searchedProjects).toEqual([OPS_PROJECT_ID]);
    expect(result.structured?.searched_spaces).toEqual(["ops"]);
  });

  it.each([
    ["a Fold project slug", "stray-repo"],
    ["the Fold project slug behind a real space", "research-fold"],
    ["a raw Fold project id", RESEARCH_PROJECT_ID],
    ["an unknown slug", "nowhere"],
  ])("refuses %s as a space before any Fold call", async (_what, space) => {
    const error = await refusal(run(harness(), "memory_search", { query: "anything", space }));

    expect(error.code).toBe("not_found");
    expect(foldMethodsCalled()).toEqual([]);
  });

  it("says a space it could not search was not searched, rather than empty", async () => {
    foldSpies.get("search")!.mockImplementation(async (project: string) => {
      searchedProjects.push(project);
      if (project === OPS_PROJECT_ID) {
        throw new Error("Fold API POST /projects/x/search failed (500)");
      }
      return { query: "q", results: [] };
    });
    const result = await run(harness(), "memory_search", { query: "restart order" });

    expect(result.structured?.hits).toEqual([]);
    expect(result.structured?.unsearched_spaces).toEqual(["ops"]);
    expect(result.text).toContain("No matches in research.");
    expect(result.text).toContain("Not searched just now: ops.");
  });
});

describe("memory_read", () => {
  it("reads exactly the lines a search hit points at", async () => {
    const ctx = harness();
    const search = await run(ctx, "memory_search", { query: "how do we price seats", space: "research" });
    const ref = (search.structured?.hits as Array<{ ref: string }>)[0]!.ref;

    const read = await run(ctx, "memory_read", { ref });

    expect(read.text).toBe("research:decisions/pricing.md#L2-3\n\nWe charge per seat.\nAnnual plans get two months free.\n");
    expect(read.structured).toMatchObject({ space: "research", path: "decisions/pricing.md", truncated: false });
    expect(ctx.methodsCalled).toEqual(["memory_systems.context_search", "memory_systems.read_file"]);
    // Reading is Player One's own file read; Fold is asked for nothing.
    expect(foldMethodsCalled()).toEqual(["search"]);
  });

  it("reads one line for #L<n>, as a source link means", async () => {
    const read = await run(harness(), "memory_read", { ref: "research:decisions/pricing.md#L4" });

    expect(read.text).toBe("research:decisions/pricing.md#L4\n\nReviewed quarterly.\n");
  });

  it.each([
    ["a '..' escape", "research:../../../outside/secret.md"],
    ["an absolute path", "research:/etc/passwd"],
    ["a symlink out of the root", "research:leak.md#L1-1"],
    ["another space's file under this space's name", "research:runbook.md"],
    ["a file under an unknown space", "nowhere:runbook.md"],
    ["a raw Fold project id as the space", `${RESEARCH_PROJECT_ID}:decisions/pricing.md`],
  ])("answers %s as not found, and leaks nothing", async (_what, ref) => {
    const ctx = harness();
    const error = await refusal(run(ctx, "memory_read", { ref }));

    expect(error.code).toBe("not_found");
    expect(error.message).not.toContain("HOST SECRET");
    expect(error.message).not.toContain(join(directory, "outside"));
    expect(foldMethodsCalled()).toEqual([]);
  });

  it("refuses a malformed ref before calling anything", async () => {
    const ctx = harness();
    const error = await refusal(run(ctx, "memory_read", { ref: "just-some-words" }));

    expect(error.code).toBe("invalid_argument");
    expect(ctx.methodsCalled).toEqual([]);
  });

  it("clips a long span through truncateForModel and says so", async () => {
    const research = join(directory, "spaces", "research", "memory");
    writeFileSync(
      join(research, "long.md"),
      Array.from({ length: 800 }, (_, index) => `line ${index + 1} ${"x".repeat(40)}`).join("\n"),
    );
    const read = await run(harness(), "memory_read", { ref: "research:long.md#L1-800" });

    expect(read.text).toMatch(/This excerpt is truncated at 10240 characters\. The original is \d+\./);
    expect(read.text).toContain("Ask for a narrower line range to read the rest.");
    expect(read.structured?.truncated).toBe(true);
  });
});
