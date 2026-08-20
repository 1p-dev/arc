import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";

/**
 * An operator's deliberate ignore must survive to the operator's own eyes.
 *
 * The store distinguishes `operator_ignored` from `model_not_found`, but the
 * compiler used to read only the KEY SET and collapse both to one drop reason,
 * which the presenter renders as "model not found" -- so a working, deliberate
 * substitution read as an outage (#496, live on mai 2026-08-20: terra ignored
 * at 11:40Z, the 12:52Z turn correctly served from grok-4.6, and the card said
 * "Attempting model fallback ... (model not found)").
 *
 * These tests assert the reason survives TO THE PRESENTER STRING, not merely
 * to the enum: asserting the enum alone would pass while the card still said
 * the wrong thing, which is the exact failure being fixed. The fault path is
 * pinned alongside so the calm wording can never leak into a real failure.
 */

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args) };
});

const { flushRouterCaches, markRouteModelUnavailable, primeRouterCatalog, resolveRoute } =
  await import("./router.js");
const { closeRoutingStore, setModelIgnored, setRoutingDbPathForTests, writeRoutingTable } =
  await import("./store.js");
const { setProvidersDbPathForTests } = await import("../providers/store.js");
const { formatRouteDropReason } = await import("./drop-reason.js");

const IGNORED = "anthropic/claude-opus-5";
const SERVING = "openai/gpt-5.4";

const CFG = {
  models: {
    providers: {
      anthropic: { apiKey: "sk-test", models: [{ id: "claude-opus-5" }] },
      openai: { apiKey: "sk-test", models: [{ id: "gpt-5.4" }] },
    },
  },
} as unknown as OpenClawConfig;

describe("operator_ignored survives from the store to the presenter", () => {
  let root: string;

  beforeEach(async () => {
    setLoggerOverride({ level: "silent" });
    root = fs.mkdtempSync(path.join(os.tmpdir(), "router-ignored-reason-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue([
      { provider: "anthropic", id: "claude-opus-5", contextWindow: 200_000, input: ["text"] },
      { provider: "openai", id: "gpt-5.4", contextWindow: 200_000, input: ["text"] },
    ]);
    await primeRouterCatalog(CFG);
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    setLoggerOverride(null);
    resetLogger();
  });

  it("compiles an ignored model's drop as operator_ignored, not flagged_unavailable", async () => {
    writeRoutingTable({ default: { models: [IGNORED, SERVING] } });
    setModelIgnored(IGNORED, true);
    flushRouterCaches();
    await primeRouterCatalog(CFG);

    const route = resolveRoute({ cfg: CFG, context: {} });

    expect(`${route.primary.provider}/${route.primary.model}`).toBe(SERVING);
    const entry = (route.dropped ?? []).find((row) => row.ref === IGNORED);
    expect(entry).toBeDefined();
    expect(entry?.reason).toBe("operator_ignored");
    expect(entry?.wasPrimary).toBe(true);
  });

  it("renders the ignore as calm intent, never as a failure", () => {
    const text = formatRouteDropReason("operator_ignored");
    expect(text).toBe("ignored by you");
    expect(text).not.toMatch(/not found|fail|error|unavailable/i);
  });

  it("keeps the fault path exactly as it was: model_not_found still reads as a failure", async () => {
    writeRoutingTable({ default: { models: [IGNORED, SERVING] } });
    markRouteModelUnavailable("anthropic", "claude-opus-5");
    flushRouterCaches();
    await primeRouterCatalog(CFG);

    const route = resolveRoute({ cfg: CFG, context: {} });

    const entry = (route.dropped ?? []).find((row) => row.ref === IGNORED);
    expect(entry?.reason).toBe("flagged_unavailable");
    expect(formatRouteDropReason("flagged_unavailable")).toBe("model not found");
  });
});
