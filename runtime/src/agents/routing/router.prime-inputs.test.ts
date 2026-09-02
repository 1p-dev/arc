import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

const { _routerInternals, getPrimedInputModalities, primeRouterCatalog } =
  await import("./router.js");

/**
 * The seam that makes the agency-agent#242 admission gate live rather than
 * inert: `input` is declared on every catalogue row, but the fallback chain can
 * only read it if the prime carries it across. Nothing else in the runtime
 * exercises this, and a prime that quietly dropped the field would leave every
 * modality decision reading "unknown" -- lenient, silent and always wrong.
 */
describe("primeRouterCatalog input modalities", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    loadModelCatalog.mockReset();
  });

  afterEach(() => {
    _routerInternals.primedCatalogForTests = null;
    setLoggerOverride(null);
    resetLogger();
  });

  it("carries each row's declared input list through to the fallback reader", async () => {
    loadModelCatalog.mockResolvedValue([
      { id: "vision-model", provider: "openai", input: ["text", "image"], contextWindow: 200_000 },
      { id: "text-model", provider: "deepseek", input: ["text"], contextWindow: 128_000 },
    ]);

    await primeRouterCatalog();

    expect(getPrimedInputModalities("openai", "vision-model")).toEqual(["text", "image"]);
    expect(getPrimedInputModalities("deepseek", "text-model")).toEqual(["text"]);
  });

  it("reports an undeclared or empty input list as unknown, not as text-only", async () => {
    // Discovered rows arrive without one. Reading absence as "no image" would
    // refuse working candidates over a data gap, so it must stay undefined.
    loadModelCatalog.mockResolvedValue([
      { id: "discovered", provider: "custom", contextWindow: 32_000 },
      { id: "empty-input", provider: "custom", input: [], contextWindow: 32_000 },
    ]);

    await primeRouterCatalog();

    expect(getPrimedInputModalities("custom", "discovered")).toBeUndefined();
    expect(getPrimedInputModalities("custom", "empty-input")).toBeUndefined();
  });
});
