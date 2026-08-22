import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { modelKey } from "./model-key.js";

/**
 * #571. The claim this module exists to make is that the listing equals what the
 * POST surfaces will ACCEPT -- so the interesting tests are the exclusions, not
 * the happy path. A list that simply returned the catalogue would pass a shape
 * test and still be wrong the moment an operator switched a provider off.
 *
 * The catalogue and the two operator readers are mocked; `resolveRunPrimaryRefusal`
 * is deliberately NOT, because it is the thing under test. Mocking the predicate
 * would leave this asserting that a mock returns what it was told to.
 */

const loadModelCatalog = vi.fn();
const readOperatorDisabledProviderIds = vi.fn();
const readOperatorIgnoredModelKeys = vi.fn();

vi.mock("./model-catalog.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

vi.mock("./model-selection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-selection.js")>();
  return {
    ...actual,
    readOperatorDisabledProviderIds: () => readOperatorDisabledProviderIds(),
    readOperatorIgnoredModelKeys: () => readOperatorIgnoredModelKeys(),
  };
});

const { listServableModels } = await import("./servable-models.js");

const cfg = {} as OpenClawConfig;

function catalogue(entries: Array<{ provider: string; id: string }>) {
  loadModelCatalog.mockResolvedValue(entries.map((e) => ({ ...e, name: e.id })));
}

beforeEach(() => {
  vi.clearAllMocks();
  readOperatorDisabledProviderIds.mockReturnValue(new Set<string>());
  readOperatorIgnoredModelKeys.mockReturnValue(new Set<string>());
});

describe("listServableModels", () => {
  it("lists a catalogue member as a qualified provider/model id", async () => {
    catalogue([{ provider: "anthropic", id: "claude-sonnet-5" }]);
    expect(await listServableModels({ cfg })).toEqual([
      { id: "anthropic/claude-sonnet-5", provider: "anthropic" },
    ]);
  });

  it("omits a model whose provider the operator switched off", async () => {
    catalogue([
      { provider: "anthropic", id: "claude-sonnet-5" },
      { provider: "openai-codex", id: "gpt-5.6-terra" },
    ]);
    readOperatorDisabledProviderIds.mockReturnValue(new Set(["openai-codex"]));
    const ids = (await listServableModels({ cfg })).map((entry) => entry.id);
    expect(ids).toEqual(["anthropic/claude-sonnet-5"]);
  });

  it("omits a model the operator ignored, without touching its neighbours", async () => {
    catalogue([
      { provider: "anthropic", id: "claude-sonnet-5" },
      { provider: "anthropic", id: "claude-opus-4-8" },
    ]);
    readOperatorIgnoredModelKeys.mockReturnValue(
      new Set([modelKey("anthropic", "claude-opus-4-8")]),
    );
    const ids = (await listServableModels({ cfg })).map((entry) => entry.id);
    expect(ids).toEqual(["anthropic/claude-sonnet-5"]);
  });

  it("is empty when the catalogue is, rather than inventing a default", async () => {
    catalogue([]);
    expect(await listServableModels({ cfg })).toEqual([]);
  });
});
