import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureCatalogue } from "../../test/helpers/models.js";
import {
  buildPublishedCatalogue,
  canonicalJson,
  checkAccountReadableByLenientRuntimes,
  checkCatalogueRules,
  checkRetirements,
  compileRemovedPattern,
  LENIENT_READ_ACCOUNT_FIELDS,
  parseJsonc,
  PROVIDER_PLANS,
  publishedProviderFile,
  type ProviderAccount,
  publishedProviderFileName,
  readIndexSource,
  readProviderFile,
  readPublishedIndex,
  runtimeSatisfiesMinimum,
  sha256Hex,
} from "./catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  catalogueSourceDir,
  readCatalogueSources,
} from "./catalogue-holder.js";

// Synthetic rows only: this suite pins the FORMAT, so it must not move when a
// real model is added or retired.
const chatRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Fixture ${id}`,
  api: "openai-completions",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 8_192, // secret-scan-ok: model output limit
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  tokenizerFamily: "fixture-provider",
  capabilities: { agentic: "native", vision: "unsupported" },
  effort: { levels: ["off"], native: "off", default: "off" },
  ...extra,
});

const providerFile = (overrides: Record<string, unknown> = {}) => ({
  provider: "fixture-provider",
  models: [chatRow("fixture-flagship", { recommended: true }), chatRow("fixture-small")],
  superseded: { "fixture-old": "fixture-flagship" },
  removed: [{ idPattern: "fixture-gone", flags: "i" }],
  disabled: [],
  ...overrides,
});

const read = (raw: unknown, runtimeVersion?: string) =>
  readProviderFile(raw, { provider: "fixture-provider", runtimeVersion });

const errorsOf = (raw: unknown, runtimeVersion?: string) => {
  const result = read(raw, runtimeVersion);
  return result.ok ? [] : result.errors;
};

describe("the bundled catalogue", () => {
  it("validates, names a provider file for every index entry, and loads", () => {
    const { index, files } = readCatalogueSources(catalogueSourceDir());
    expect(index.providers.length).toBeGreaterThan(0);
    for (const provider of index.providers) {
      const result = readProviderFile(files.get(provider), { provider });
      expect(result.ok ? [] : result.errors, provider).toEqual([]);
    }
    expect(bundledCatalogue().providers.map((provider) => provider.id)).toEqual(index.providers);
  });

  it("hashes each provider file over its canonical published bytes", () => {
    const dir = catalogueSourceDir();
    const snapshot = bundledCatalogue();
    for (const provider of snapshot.providers) {
      const source = parseJsonc(fs.readFileSync(path.join(dir, `${provider.id}.jsonc`), "utf8"));
      const bytes = canonicalJson(publishedProviderFile(source));
      expect(provider.sha256, provider.id).toBe(sha256Hex(bytes));
    }
    expect(readPublishedIndex(JSON.parse(snapshot.indexBytes))).toMatchObject({ ok: true });
  });
});

describe("the strict schema", () => {
  it("accepts a well-formed provider file", () => {
    expect(errorsOf(providerFile())).toEqual([]);
  });

  it("refuses a field the runtime does not know, on a row and on the file", () => {
    expect(errorsOf(providerFile({ models: [chatRow("a", { recommended: true, surprise: 1 })] }))).toEqual([
      'fixture-provider.models[0] (a): unknown field "surprise"',
    ]);
    expect(errorsOf({ ...providerFile(), baseUrl: "https://example.invalid" })).toEqual([
      'fixture-provider: unknown field "baseUrl"',
    ]);
  });

  it("requires every fact a row used to take from a code default", () => {
    for (const field of ["tokenizerFamily", "capabilities", "effort", "reasoning", "input"]) {
      const row: Record<string, unknown> = chatRow("a", { recommended: true });
      delete row[field];
      expect(errorsOf(providerFile({ models: [row] })).join("\n"), field).toContain(`missing "${field}"`);
    }
    const noAgentic = chatRow("a", { recommended: true, capabilities: { coding: "native" } });
    expect(errorsOf(providerFile({ models: [noAgentic] })).join("\n")).toContain('missing "agentic"');
  });

  it("refuses what only code may derive: the fast toggle and supportsTools", () => {
    const fastToggle = chatRow("a", {
      recommended: true,
      effort: { levels: ["off"], native: "off", default: "off", toggles: { fast: true } },
    });
    expect(errorsOf(providerFile({ models: [fastToggle] })).join("\n")).toContain("toggles.fast is derived");
    const tools = chatRow("a", { recommended: true, compat: { supportsTools: false } });
    expect(errorsOf(providerFile({ models: [tools] })).join("\n")).toContain('unknown field "supportsTools"');
  });

  it("holds a fast kind older runtimes do not know to the release that reads it", () => {
    const speed = (extra: Record<string, unknown>) =>
      providerFile({
        models: [chatRow("a", { recommended: true }), chatRow("b", { fast: { kind: "speed" }, ...extra })],
        superseded: {},
      });
    const gated = { api: "anthropic-messages", minRuntimeVersion: "4.0.24" };
    expect(errorsOf(speed(gated))).toEqual([]);
    expect(errorsOf(speed({ ...gated, minRuntimeVersion: "4.1.0" }))).toEqual([]);
    expect(errorsOf(speed({ api: "anthropic-messages" })).join("\n")).toContain("needs minRuntimeVersion 4.0.24");
    expect(errorsOf(speed({ ...gated, minRuntimeVersion: "4.0.23" })).join("\n")).toContain(
      "needs minRuntimeVersion 4.0.24",
    );
    expect(errorsOf(speed({ ...gated, api: "openai-responses" })).join("\n")).toContain(
      'fast kind "speed" needs api "anthropic-messages"',
    );
    // A runtime older than the gate never sees the row, so it never meets the kind.
    expect(errorsOf(speed(gated), "4.0.23")).toEqual([]);
  });

  it("refuses a dispatchable row with no price, and an effort default outside its levels", () => {
    const { cost: _cost, ...noCost } = chatRow("a", { recommended: true });
    expect(errorsOf(providerFile({ models: [noCost] })).join("\n")).toContain("has an api but no cost");
    const badDefault = chatRow("a", { recommended: true, effort: { levels: ["off"], native: "off", default: "max" } });
    expect(errorsOf(providerFile({ models: [badDefault] })).join("\n")).toContain("is not one of its levels");
  });

  it("holds the provider rules: one default, one-step successors on current rows", () => {
    expect(errorsOf(providerFile({ models: [chatRow("a"), chatRow("b")], superseded: {} }))).toEqual([
      "fixture-provider must have exactly one recommended row, has 0",
    ]);
    expect(errorsOf(providerFile({ superseded: { "fixture-old": "fixture-missing" } })).join("\n")).toContain(
      "is not a current fixture-provider row",
    );
    expect(
      errorsOf(
        providerFile({ superseded: { "fixture-older": "fixture-old", "fixture-old": "fixture-flagship" } }),
      ).join("\n"),
    ).toContain("takes two steps");
    expect(errorsOf(providerFile({ superseded: { "fixture-small": "fixture-flagship" } })).join("\n")).toContain(
      "is still a current row",
    );
    expect(errorsOf(providerFile({ disabled: [chatRow("fixture-small")] })).join("\n")).toContain("appears twice");
  });

  it("accepts each provider-level account field, and refuses one it does not know", () => {
    const account = {
      termsNote: "the plan's terms restrict it to interactive coding tools",
      billingNote: "usage past the quota is billed at list price from purchased credits",
      accountPlan: true,
    };
    for (const [field, value] of Object.entries(account)) {
      const result = read(providerFile({ account: { [field]: value } }));
      expect(result.ok ? [] : result.errors, field).toEqual([]);
      expect(result.ok && result.value.account, field).toEqual({ [field]: value });
    }
    const plain = read(providerFile());
    expect(plain.ok).toBe(true);
    expect(plain.ok ? Object.keys(plain.value) : []).not.toContain("account");
    expect(errorsOf(providerFile({ account: { ...account, discount: 0.5 } }))).toEqual([
      'fixture-provider.account: unknown field "discount"',
    ]);
    expect(errorsOf(providerFile({ account: { termsNote: "" } }))).toEqual([
      "fixture-provider.account.termsNote must be non-empty plain text",
    ]);
    expect(errorsOf(providerFile({ account: { accountPlan: "yes" } }))).toEqual([
      "fixture-provider.account.accountPlan must be true or false",
    ]);
    // `unattended` always travels with a note: a runtime that does not know it drops it,
    // and the block must not be left empty there.
    const noUnattended = { termsNote: "the plan's terms allow interactive coding tools only", unattended: false };
    const withFlag = read(providerFile({ account: noUnattended }));
    expect(withFlag.ok ? [] : withFlag.errors).toEqual([]);
    expect(withFlag.ok && withFlag.value.account).toEqual(noUnattended);
    expect(errorsOf(providerFile({ account: { ...noUnattended, unattended: true } }))).toEqual([
      "fixture-provider.account.unattended must be false (leave it out when unattended use is allowed)",
    ]);
    expect(errorsOf(providerFile({ account: {} }))).toEqual([
      "fixture-provider.account is empty; leave it out instead",
    ]);
  });

  it('accepts each provider plan kind, and refuses one it does not know or a switch "always" already answers', () => {
    for (const plan of PROVIDER_PLANS) {
      const result = read(providerFile({ account: { billingNote: "Plan billing.", plan } }));
      expect(result.ok ? [] : result.errors, plan).toEqual([]);
      expect(result.ok && result.value.account, plan).toEqual({ billingNote: "Plan billing.", plan });
    }
    expect(errorsOf(providerFile({ account: { plan: "sometimes" } }))).toEqual([
      'fixture-provider.account.plan must be one of always, oauth, not "sometimes"',
    ]);
    expect(errorsOf(providerFile({ account: { plan: "always", accountPlan: true } }))).toEqual([
      'fixture-provider.account.accountPlan asks a question plan "always" already answers; leave it out',
    ]);
    // "oauth" leaves room for the per-account answer on its API keys.
    expect(errorsOf(providerFile({ account: { plan: "oauth", accountPlan: true } }))).toEqual([]);
  });

  it("accepts the agent-use note's links only with the note, as a label and 1 to 5 https links", () => {
    const note = { billingNote: "Plan billing.", agentUseDefault: "off", agentUseNote: "Why the terms matter." };
    const links = { label: "Their answers", urls: ["https://example.com/a", "https://example.com/b"] };
    const result = read(providerFile({ account: { ...note, agentUseNoteLinks: links } }));
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.account).toEqual({ ...note, agentUseNoteLinks: links });
    const at = "fixture-provider.account.agentUseNoteLinks";
    expect(errorsOf(providerFile({ account: { billingNote: "Plan billing.", agentUseNoteLinks: links } }))).toEqual([
      `${at} follow agentUseNote, and there is none`,
    ]);
    const bad = (value: unknown) => errorsOf(providerFile({ account: { ...note, agentUseNoteLinks: value } }));
    expect(bad("https://example.com/a")).toEqual([`${at} must be an object of label and urls`]);
    expect(bad({ urls: links.urls })).toEqual([`${at}: missing "label"`]);
    expect(bad({ ...links, label: " " })).toEqual([`${at}.label must be non-empty plain text`]);
    expect(bad({ ...links, extra: 1 })).toEqual([`${at}: unknown field "extra"`]);
    expect(bad({ ...links, urls: [] })).toEqual([`${at}.urls must be a list of 1 to 5 links`]);
    expect(bad({ ...links, urls: Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`) })).toEqual([
      `${at}.urls must be a list of 1 to 5 links`,
    ]);
    expect(bad({ ...links, urls: ["http://example.com/a"] })).toEqual([`${at}.urls[0] must be an https URL`]);
  });

  it("gates an account block no older lenient runtime could read (publish only; the runtime reads it)", () => {
    const check = (account: Record<string, unknown> | undefined) =>
      checkAccountReadableByLenientRuntimes({
        provider: "fixture-provider",
        ...(account ? { account: account as ProviderAccount } : {}),
      });
    expect(check(undefined)).toEqual([]);
    for (const field of LENIENT_READ_ACCOUNT_FIELDS) {
      const value = field === "accountPlan" ? true : "A note.";
      expect(check({ [field]: value, plan: "oauth" }), field).toEqual([]);
    }
    expect(check({ plan: "always" })).toEqual([
      "fixture-provider.account carries none of termsNote, billingNote, accountPlan; an older runtime would drop the rest and refuse the empty block, so add one (a billingNote, say)",
    ]);
    // The strict read itself accepts a plan-only block: the rule is about older readers.
    expect(errorsOf(providerFile({ account: { plan: "always" } }))).toEqual([]);
  });

  it("refuses a stateful regex flag on a removed entry", () => {
    expect(errorsOf(providerFile({ removed: [{ idPattern: "x", flags: "g" }] })).join("\n")).toContain(
      "flags may only hold",
    );
  });
});

describe("the naming fields", () => {
  const named = chatRow("fixture-flagship", {
    recommended: true,
    input: ["text", "image"],
    capabilities: { agentic: "native" },
    otherIds: ["fixture-flagship-preview", "fixture.flagship"],
    alias: "fixture-top",
    defaultFor: ["image-description"],
    harnessNames: { claude: "fixture-tier", "claude-cli": "fixture-tier" },
    compat: { openAiPayloadNormalization: "moonshot-thinking" },
  });

  it("accepts each field on a current row and carries it through", () => {
    const result = read(providerFile({ models: [named, chatRow("fixture-small")] }));
    expect(result.ok ? [] : result.errors).toEqual([]);
    const row = result.ok ? result.value.models[0] : undefined;
    expect(row).toMatchObject({
      otherIds: ["fixture-flagship-preview", "fixture.flagship"],
      alias: "fixture-top",
      defaultFor: ["image-description"],
      harnessNames: { claude: "fixture-tier", "claude-cli": "fixture-tier" },
      compat: { openAiPayloadNormalization: "moonshot-thinking" },
    });
  });

  it("refuses a malformed field", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ otherIds: [] }, "otherIds must be a non-empty array"],
      [{ otherIds: [" fixture-x"] }, "otherIds[0] must be a non-empty string without surrounding space"],
      [{ alias: "Fixture" }, "alias must be one lowercase word"],
      [{ alias: "fixture/top" }, "alias must be one lowercase word"],
      [{ alias: "fixture-top[high]" }, "alias must be one lowercase word"],
      [{ defaultFor: ["compaction"] }, "defaultFor[0] must be one of image-description, web-search"],
      [{ defaultFor: ["image-description", "image-description"] }, "defaultFor repeats a purpose"],
      [{ harnessNames: {} }, "harnessNames must be a non-empty object"],
      [{ harnessNames: { codex: "x" } }, 'harnessNames: unknown field "codex"'],
      [{ harnessNames: { claude: "" } }, "harnessNames.claude must be a non-empty string"],
      [{ compat: { openAiPayloadNormalization: "default" } }, "openAiPayloadNormalization must be one of"],
      [{ compat: { anthropicAdaptiveThinking: "yes" } }, "compat.anthropicAdaptiveThinking must be true or false"],
      [
        { compat: { anthropicAdaptiveThinking: true } },
        'compat.anthropicAdaptiveThinking needs api "anthropic-messages"',
      ],
    ];
    for (const [extra, message] of cases) {
      const row = chatRow("fixture-flagship", { recommended: true, input: ["text", "image"], ...extra });
      expect(errorsOf(providerFile({ models: [row] })).join("\n"), JSON.stringify(extra)).toContain(message);
    }
  });

  it("makes an image-description default take image input", () => {
    const textOnly = chatRow("fixture-flagship", { recommended: true, defaultFor: ["image-description"] });
    expect(errorsOf(providerFile({ models: [textOnly] }))).toEqual([
      "fixture-provider.models[0] (fixture-flagship) is a default for image-description but takes no image input",
    ]);
  });

  it("takes web-search as a purpose, only on a row that dispatches", () => {
    const searcher = chatRow("fixture-flagship", { recommended: true, defaultFor: ["web-search"] });
    const accepted = read(providerFile({ models: [searcher] }));
    expect(accepted.ok ? [] : accepted.errors).toEqual([]);
    const { api: _api, ...noApi } = searcher as Record<string, unknown>;
    expect(errorsOf(providerFile({ models: [noApi] }))).toContain(
      "fixture-provider.models[0] (fixture-flagship) is a default for web-search but has no api to be sent on",
    );
  });

  it("gives every name on a provider one owner, ignoring case", () => {
    const clash = (models: unknown[], extra: Record<string, unknown> = {}) =>
      errorsOf(providerFile({ models, ...extra })).join("\n");
    const flagship = (extra: Record<string, unknown>) => chatRow("fixture-flagship", { recommended: true, ...extra });
    expect(clash([flagship({ otherIds: ["FIXTURE-SMALL"] }), chatRow("fixture-small")])).toContain(
      '"FIXTURE-SMALL" (an other id of fixture-provider/fixture-flagship) is already the id of fixture-provider/fixture-small',
    );
    expect(clash([flagship({ otherIds: ["fixture-old"] }), chatRow("fixture-small")])).toContain(
      "is already an other id of fixture-provider/fixture-flagship",
    );
    expect(
      clash([flagship({ otherIds: ["fixture-x"] }), chatRow("fixture-small", { otherIds: ["Fixture-X"] })]),
    ).toContain('"Fixture-X" (an other id of fixture-provider/fixture-small) is already an other id of');
    expect(clash([flagship({ otherIds: ["fixture-x", "FIXTURE-X"] }), chatRow("fixture-small")])).toContain(
      'lists the other id "FIXTURE-X" twice',
    );
    expect(clash([flagship({ otherIds: ["fixture-gone"] }), chatRow("fixture-small")])).toContain(
      'the other id "fixture-gone" is matched by a removed entry',
    );
    // A disabled row keeps its other ids, so they come back with it; they still count.
    expect(
      clash([flagship({ otherIds: ["fixture-paused-preview"] }), chatRow("fixture-small")], {
        disabled: [chatRow("fixture-paused", { otherIds: ["fixture-paused-preview"] })],
      }),
    ).toContain('"fixture-paused-preview" (an other id of fixture-provider/fixture-paused) is already an other id of');
    // The one overlap allowed: a paused row may be superseded meanwhile, by its id or an other id.
    expect(
      errorsOf(
        providerFile({
          superseded: { "fixture-paused": "fixture-flagship", "fixture.paused": "fixture-flagship" },
          disabled: [chatRow("fixture-paused", { otherIds: ["fixture.paused"] })],
        }),
      ),
    ).toEqual([]);
  });

  it("keeps roles on serving rows: one default per purpose, no alias or default on a disabled row", () => {
    const image = { input: ["text", "image"], capabilities: { agentic: "native" }, defaultFor: ["image-description"] };
    expect(
      errorsOf(
        providerFile({
          models: [chatRow("fixture-flagship", { recommended: true, ...image }), chatRow("fixture-small", image)],
        }),
      ),
    ).toEqual(["fixture-provider has 2 defaults for image-description: fixture-flagship, fixture-small"]);
    const paused = chatRow("fixture-paused", { alias: "fixture-paused", ...image });
    expect(errorsOf(providerFile({ disabled: [paused] }))).toEqual([
      "fixture-provider/fixture-paused is disabled, so it cannot carry alias; move it to a current row",
      "fixture-provider/fixture-paused is disabled, so it cannot carry defaultFor; move it to a current row",
    ]);
  });

  it("points each harness name at one row", () => {
    const tier = { harnessNames: { claude: "fixture-tier" } };
    expect(
      errorsOf(
        providerFile({
          models: [chatRow("fixture-flagship", { recommended: true, ...tier }), chatRow("fixture-small", tier)],
        }),
      ),
    ).toEqual([
      'fixture-provider: the claude harness name "fixture-tier" is on both fixture-flagship and fixture-small',
    ]);
    // The same name under two harnesses is two names.
    const split = chatRow("fixture-small", { harnessNames: { "claude-cli": "fixture-tier" } });
    expect(
      errorsOf(providerFile({ models: [chatRow("fixture-flagship", { recommended: true, ...tier }), split] })),
    ).toEqual([]);
  });

  it("is exercised by the fixture catalogue, one field at a time", () => {
    const rows = fixtureCatalogue().providers.flatMap((provider) => provider.models);
    expect(rows.some((row) => (row.otherIds?.length ?? 0) > 0)).toBe(true);
    expect(rows.some((row) => row.alias !== undefined)).toBe(true);
    expect(rows.some((row) => row.defaultFor?.includes("image-description"))).toBe(true);
    expect(rows.some((row) => row.harnessNames?.claude !== row.harnessNames?.["claude-cli"])).toBe(true);
    expect(rows.some((row) => row.compat?.openAiPayloadNormalization === "moonshot-thinking")).toBe(true);
  });
});

describe("imageGeometry", () => {
  const imageRow = (extra: Record<string, unknown> = {}) =>
    chatRow("fixture-image", {
      capabilities: { agentic: "limited", image: "native", chat: "unsupported" },
      ...extra,
    });
  const withRows = (...rows: unknown[]) =>
    providerFile({ models: [chatRow("fixture-flagship", { recommended: true }), ...rows] });

  it("accepts a narrower geometry on an image row and carries it", () => {
    const geometry = { sizes: ["1024x1024"], resolutions: ["1K"] };
    const result = read(withRows(imageRow({ imageGeometry: geometry })));
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.models[1]?.imageGeometry).toEqual(geometry);
  });

  it("refuses a malformed geometry, and one on a row that does not make images", () => {
    const cases: Array<[unknown, string]> = [
      [imageRow({ imageGeometry: {} }), "imageGeometry must be a non-empty object"],
      [imageRow({ imageGeometry: { qualities: ["high"] } }), 'imageGeometry: unknown field "qualities"'],
      [imageRow({ imageGeometry: { sizes: [] } }), "imageGeometry.sizes must be a non-empty list of strings"],
      [imageRow({ imageGeometry: { sizes: "1024x1024" } }), "imageGeometry.sizes must be a non-empty list of strings"],
      [imageRow({ imageGeometry: { sizes: ["1K", "1K"] } }), "imageGeometry.sizes repeats a value"],
      [
        chatRow("fixture-small", { imageGeometry: { sizes: ["1024x1024"] } }),
        'imageGeometry is only for a row with capabilities.image "native"',
      ],
    ];
    for (const [row, message] of cases) {
      expect(errorsOf(withRows(row)).join("\n"), message).toContain(message);
    }
  });
});

describe("judgementFallbackRank", () => {
  const decisionRow = (extra: Record<string, unknown> = {}, judgement = "limited") =>
    chatRow("fixture-decider", {
      api: undefined,
      capabilities: { agentic: "limited", judgement, chat: "unsupported", "tool-use": "unsupported" },
      ...extra,
    });
  const withRows = (...rows: unknown[]) =>
    providerFile({
      judgementApi: "openai-decisions",
      models: [chatRow("fixture-flagship", { recommended: true }), ...rows],
    });

  it("is accepted on a row graded judgement limited, and carried to the projection", () => {
    const result = read(withRows(decisionRow({ judgementFallbackRank: 1 })));
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.models[1]?.judgementFallbackRank).toBe(1);
  });

  it("is refused when it is not a whole number from 1, or the row is not a limited decision model", () => {
    const cases: Array<[unknown, string]> = [
      [decisionRow({ judgementFallbackRank: 0 }), "judgementFallbackRank must be a whole number from 1"],
      [decisionRow({ judgementFallbackRank: 1.5 }), "judgementFallbackRank must be a whole number from 1"],
      [decisionRow({ judgementFallbackRank: "1" }), "judgementFallbackRank must be a whole number from 1"],
      [decisionRow({ judgementFallbackRank: 1 }, "native"), 'only for a row with capabilities.judgement "limited"'],
      [chatRow("fixture-small", { judgementFallbackRank: 1 }), 'only for a row with capabilities.judgement "limited"'],
    ];
    for (const [row, message] of cases) {
      expect(errorsOf(withRows(row)).join("\n"), message).toContain(message);
    }
  });
});

describe("a decision provider's wire: judgementApi and judgementPath", () => {
  const decisionRow = (judgement = "native") =>
    chatRow("fixture-decider", {
      api: undefined,
      capabilities: { agentic: "limited", judgement, chat: "unsupported", "tool-use": "unsupported" },
    });
  const decisions = (overrides: Record<string, unknown> = {}) =>
    providerFile({ models: [chatRow("fixture-flagship", { recommended: true }), decisionRow()], ...overrides });

  it("is carried with the provider, and the path with it", () => {
    for (const api of ["typesafe-decisions", "openai-decisions", "google-decisions"]) {
      const result = read(decisions({ judgementApi: api, judgementPath: "/api/alpha/decisions" }));
      expect(result.ok ? [] : result.errors, api).toEqual([]);
      expect(result.ok && result.value).toMatchObject({ judgementApi: api, judgementPath: "/api/alpha/decisions" });
    }
  });

  it("is required of a provider with a decision row, native or limited, and of no other", () => {
    for (const judgement of ["native", "limited"]) {
      const file = providerFile({
        models: [chatRow("fixture-flagship", { recommended: true }), decisionRow(judgement)],
      });
      expect(errorsOf(file).join("\n"), judgement).toContain("has decision rows (fixture-decider) but no judgementApi");
    }
    expect(errorsOf(providerFile())).toEqual([]);
  });

  it("refuses a wire it does not know, and a path without a wire", () => {
    expect(errorsOf(decisions({ judgementApi: "acme-wire" })).join("\n")).toContain(
      "fixture-provider.judgementApi must be one of typesafe-decisions, openai-decisions, google-decisions",
    );
    expect(errorsOf(providerFile({ judgementPath: "decisions" })).join("\n")).toContain(
      "judgementPath is only for a provider with a judgementApi",
    );
  });

  it("refuses a path that could send the key to another host or out of the base", () => {
    for (const judgementPath of [
      "https://evil.example/decisions",
      "//evil.example/decisions",
      "http:evil.example",
      "/\\evil.example",
      "../decisions",
      "v1/./decisions",
      "%2e%2e/decisions",
      "decisions?x=1",
      "decisions#x",
      "with space",
      "",
      "x".repeat(201),
      7,
    ]) {
      expect(
        errorsOf(decisions({ judgementApi: "typesafe-decisions", judgementPath })).join("\n"),
        String(judgementPath),
      ).toContain("judgementPath must be a path on the connection's host");
    }
  });

  it("is set aside with its path by a lenient read that does not know the wire, keeping the decision rows", () => {
    const result = readProviderFile(decisions({ judgementApi: "future-wire", judgementPath: "/x/decisions" }), {
      provider: "fixture-provider",
      lenient: true,
    });
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value).not.toHaveProperty("judgementApi");
    expect(result.ok && result.value).not.toHaveProperty("judgementPath");
    expect(result.ok && result.value.models.map((row) => row.id)).toContain("fixture-decider");
    expect(result.ok && result.ignored.join("\n")).toContain('unknown judgementApi "future-wire"');
  });

  it("is set aside with its wire by a lenient read that cannot read the path, so the wire's own path is never called", () => {
    const result = readProviderFile(
      decisions({ judgementApi: "typesafe-decisions", judgementPath: "v1:run/decisions" }),
      {
        provider: "fixture-provider",
        lenient: true,
      },
    );
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value).not.toHaveProperty("judgementApi");
    expect(result.ok && result.value).not.toHaveProperty("judgementPath");
    expect(result.ok && result.value.models.map((row) => row.id)).toContain("fixture-decider");
  });

  it("refuses a decision provider without a wire on a lenient read too: the catalogue in hand stays", () => {
    const result = readProviderFile(decisions(), { provider: "fixture-provider", lenient: true });
    expect(result.ok ? [] : result.errors.join("\n")).toContain(
      "has decision rows (fixture-decider) but no judgementApi",
    );
  });
});

describe("judgementLimits", () => {
  const decisionRow = (extra: Record<string, unknown> = {}, judgement = "native") =>
    chatRow("fixture-decider", {
      api: undefined,
      capabilities: { agentic: "limited", judgement, chat: "unsupported", "tool-use": "unsupported" },
      ...extra,
    });
  const withRows = (...rows: unknown[]) =>
    providerFile({
      judgementApi: "typesafe-decisions",
      models: [chatRow("fixture-flagship", { recommended: true }), ...rows],
    });

  it("is carried on a decision row, native or limited", () => {
    for (const judgement of ["native", "limited"]) {
      const limits = { maxQuestionInputTokens: 32_000, maxRequestInputTokens: 64_000 };
      const result = read(withRows(decisionRow({ judgementLimits: limits }, judgement)));
      expect(result.ok ? [] : result.errors, judgement).toEqual([]);
      expect(result.ok && result.value.models[1]?.judgementLimits).toEqual(limits);
    }
  });

  it("refuses limits that are not two whole numbers with the question no larger than the total, or on a chat row", () => {
    const cases: Array<[unknown, string]> = [
      [
        decisionRow({ judgementLimits: { maxQuestionInputTokens: 0, maxRequestInputTokens: 64_000 } }),
        "judgementLimits.maxQuestionInputTokens must be a positive whole number of tokens",
      ],
      [
        decisionRow({ judgementLimits: { maxQuestionInputTokens: 32_000, maxRequestInputTokens: 1.5 } }),
        "judgementLimits.maxRequestInputTokens must be a positive whole number of tokens",
      ],
      [
        decisionRow({ judgementLimits: { maxQuestionInputTokens: 32_000 } }),
        'judgementLimits: missing "maxRequestInputTokens"',
      ],
      [
        decisionRow({ judgementLimits: { maxQuestionInputTokens: 1, maxRequestInputTokens: 2, maxOutputTokens: 3 } }),
        'judgementLimits: unknown field "maxOutputTokens"',
      ],
      [
        decisionRow({ judgementLimits: { maxQuestionInputTokens: 64_001, maxRequestInputTokens: 64_000 } }),
        "judgementLimits.maxQuestionInputTokens cannot be more than maxRequestInputTokens",
      ],
      [
        decisionRow({ judgementLimits: 64_000 }),
        "judgementLimits must be an object of maxQuestionInputTokens and maxRequestInputTokens",
      ],
      [
        chatRow("fixture-small", { judgementLimits: { maxQuestionInputTokens: 1, maxRequestInputTokens: 2 } }),
        "judgementLimits is only for a decision row",
      ],
    ];
    for (const [row, message] of cases) {
      expect(errorsOf(withRows(row)).join("\n"), message).toContain(message);
    }
  });

  it("keeps the limits it knows when a lenient read meets a newer part of them", () => {
    const result = readProviderFile(
      withRows(
        decisionRow({
          judgementLimits: { maxQuestionInputTokens: 32_000, maxRequestInputTokens: 64_000, maxOutputTokens: 1 },
        }),
      ),
      { provider: "fixture-provider", lenient: true },
    );
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.models[1]?.judgementLimits).toEqual({
      maxQuestionInputTokens: 32_000,
      maxRequestInputTokens: 64_000,
    });
  });

  it("sets aside limits a lenient read cannot read, keeping the row on the default", () => {
    const result = readProviderFile(
      withRows(decisionRow({ judgementLimits: { maxQuestionInputTokens: "32k", maxRequestInputTokens: 64_000 } })),
      {
        provider: "fixture-provider",
        lenient: true,
      },
    );
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.models[1]?.id).toBe("fixture-decider");
    expect(result.ok && result.value.models[1]).not.toHaveProperty("judgementLimits");
    expect(result.ok && result.ignored.join("\n")).toContain("judgementLimits set aside");
  });
});

describe("the rules across provider files", () => {
  const provider = (id: string, rows: unknown[], superseded: Record<string, string> = {}) =>
    ({ provider: id, models: rows, superseded, removed: [], disabled: [] }) as unknown as Parameters<
      typeof checkCatalogueRules
    >[0][number];
  const flagship = (id: string, extra: Record<string, unknown> = {}) => chatRow(id, { recommended: true, ...extra });

  it("accepts aliases that are unique and name no model", () => {
    expect(
      checkCatalogueRules([
        provider("fixture-a", [flagship("fixture-a-top", { alias: "fixture-top" })]),
        provider("fixture-b", [flagship("fixture-b-top", { alias: "fixture-other" })]),
      ]),
    ).toEqual([]);
  });

  it("refuses an alias on two providers", () => {
    expect(
      checkCatalogueRules([
        provider("fixture-a", [flagship("fixture-a-top", { alias: "fixture-top" })]),
        provider("fixture-b", [flagship("fixture-b-top", { alias: "fixture-top" })]),
      ]),
    ).toEqual(['the alias "fixture-top" is on both fixture-a/fixture-a-top and fixture-b/fixture-b-top']);
  });

  it("refuses an alias that is any provider's row id, other id or superseded key", () => {
    for (const [other, owner] of [
      [provider("fixture-b", [flagship("fixture-top")]), "fixture-b/fixture-top"],
      [provider("fixture-b", [flagship("fixture-b-top", { otherIds: ["FIXTURE-TOP"] })]), "fixture-b/fixture-b-top"],
      [
        provider("fixture-b", [flagship("fixture-b-top")], { "fixture-top": "fixture-b-top" }),
        "fixture-b's superseded fixture-top",
      ],
    ] as const) {
      expect(
        checkCatalogueRules([provider("fixture-a", [flagship("fixture-a-top", { alias: "fixture-top" })]), other]),
        owner,
      ).toEqual([`the alias "fixture-top" of fixture-a/fixture-a-top is also a model id (${owner})`]);
    }
  });

  it("runs where the runtime builds a snapshot, so a catalogue breaking them is refused whole", () => {
    const index = { schemaVersion: 1, revision: 3, news: null, providers: ["fixture-a", "fixture-b"] };
    const files = new Map<string, unknown>([
      [
        "fixture-a",
        providerFile({
          provider: "fixture-a",
          models: [flagship("fixture-a-top", { alias: "fixture-top" })],
          superseded: {},
          removed: [],
        }),
      ],
      [
        "fixture-b",
        providerFile({
          provider: "fixture-b",
          models: [flagship("fixture-b-top", { alias: "fixture-top" })],
          superseded: {},
          removed: [],
        }),
      ],
    ]);
    const published = buildPublishedCatalogue(index, files);
    const snapshot = buildCatalogueSnapshot({
      index: published.index,
      indexBytes: published.indexBytes,
      files: new Map(published.providers.map((entry) => [entry.id, entry.bytes])),
      origin: "bundled",
    });
    expect(snapshot).toEqual({
      ok: false,
      errors: ['the alias "fixture-top" is on both fixture-a/fixture-a-top and fixture-b/fixture-b-top'],
    });
  });
});

describe("minRuntimeVersion", () => {
  // A row that needs a newer runtime, carrying a field this runtime does not know.
  const future = chatRow("fixture-future", { minRuntimeVersion: "9.0.0", futureField: { x: 1 } });

  it("drops a row an older runtime is too old for BEFORE validating it", () => {
    const result = read(
      providerFile({ models: [chatRow("fixture-flagship", { recommended: true }), future] }),
      "0.3.1",
    );
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.models.map((row) => row.id)).toEqual(["fixture-flagship"]);
  });

  it("validates the row strictly once the runtime is new enough", () => {
    const errors = errorsOf(
      providerFile({ models: [chatRow("fixture-flagship", { recommended: true }), future] }),
      "9.1.0",
    );
    expect(errors.join("\n")).toContain('unknown field "futureField"');
  });

  it("keeps every row on a development build and when no version is given (the gate)", () => {
    const gated = chatRow("fixture-gated", { minRuntimeVersion: "9.0.0" });
    const file = providerFile({ models: [chatRow("fixture-flagship", { recommended: true }), gated] });
    for (const version of ["0.0.0", "0.0.0-dev.20260924T0100Z+abc123", undefined]) {
      const result = read(file, version);
      expect(result.ok && result.value.models.map((row) => row.id), String(version)).toEqual([
        "fixture-flagship",
        "fixture-gated",
      ]);
    }
  });

  it("never lets a gated row be the default or a successor, so an older runtime's view stays whole", () => {
    const gatedDefault = chatRow("fixture-flagship", { recommended: true, minRuntimeVersion: "9.0.0" });
    expect(errorsOf(providerFile({ models: [gatedDefault, chatRow("fixture-small")] })).join("\n")).toContain(
      "cannot carry minRuntimeVersion",
    );
    const gatedSuccessor = chatRow("fixture-next", { minRuntimeVersion: "9.0.0" });
    const file = providerFile({
      models: [chatRow("fixture-flagship", { recommended: true }), gatedSuccessor],
      superseded: { "fixture-old": "fixture-next" },
    });
    expect(errorsOf(file).join("\n")).toContain("an older runtime would lose it");
  });

  it("compares release versions numerically", () => {
    expect(runtimeSatisfiesMinimum("0.3.220", "0.3.220")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.3.221", "0.3.220")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.3.99", "0.3.220")).toBe(false);
    expect(runtimeSatisfiesMinimum("v1.0.0", "0.9.9")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.4.0-rc.1", "0.4.0")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.0.0", "99.0.0")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.0.0-dev.202611291915+38647b1", "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum("4.0.44", "4.0.45")).toBe(false);
    expect(runtimeSatisfiesMinimum("4.0.44-dev", "4.0.45")).toBe(false);
    expect(runtimeSatisfiesMinimum("4.0.45-dev", "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum("4.0.45", "4.0.45")).toBe(true);
  });

  it("reads a deploy dev stamp as main, whatever its base (T-3b8e6c1d4f27)", () => {
    // mai on main stamped 4.0.43-dev (git describe found an older tag) while
    // its code served the rows floored at 4.0.45, the next release.
    expect(runtimeSatisfiesMinimum("4.0.43-dev.202611301448.8b74ebd1ef", "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum("4.0.44-dev.202611291915.38647b1", "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum("4.0.43-dev.202611301448.8b74ebd1ef75dd5f54bdcd5a9edf768cc5bf4b5a", "99.0.0")).toBe(
      true,
    );
    expect(runtimeSatisfiesMinimum(" 4.0.43-dev.202611301448.8b74ebd1ef ", "4.0.45")).toBe(true);
  });

  it("still compares a release stamp, or anything short of a deploy dev stamp, numerically", () => {
    expect(runtimeSatisfiesMinimum("4.0.44", "4.0.45")).toBe(false);
    expect(runtimeSatisfiesMinimum("v4.0.44", "4.0.45")).toBe(false);
    expect(runtimeSatisfiesMinimum("4.0.44-rc.1", "4.0.45")).toBe(false);
    expect(runtimeSatisfiesMinimum("4.0.44+38647b1", "4.0.45")).toBe(false);
    // Not the deploy shape: no 12-digit UTC, no sha, or a sha that is not hex.
    expect(runtimeSatisfiesMinimum("4.0.44-dev.20261129.38647b1", "4.0.45")).toBe(false);
    expect(runtimeSatisfiesMinimum("4.0.44-dev.202611291915", "4.0.45")).toBe(false);
    expect(runtimeSatisfiesMinimum("4.0.44-dev.202611291915.zzzzzzz", "4.0.45")).toBe(false);
    expect(runtimeSatisfiesMinimum("4.0.44-dev.202611291915+38647b1", "4.0.45")).toBe(false);
  });
});

describe("removed entries", () => {
  it("scope an entry to its provider, anchored at both ends", () => {
    const pattern = compileRemovedPattern("fixture-provider", { idPattern: "fixture-gone", flags: "i" });
    expect(pattern.test("fixture-provider/fixture-gone")).toBe(true);
    expect(pattern.test("FIXTURE-PROVIDER/FIXTURE-GONE")).toBe(true);
    expect(pattern.test("other-provider/fixture-gone")).toBe(false);
    expect(pattern.test("fixture-gone")).toBe(false);
    expect(pattern.test("fixture-provider/fixture-gone-mini")).toBe(false);
  });

  it("match the bare id and any provider when the entry says anyProvider", () => {
    const pattern = compileRemovedPattern("fixture-provider", { idPattern: "fixture-gone", anyProvider: true });
    expect(pattern.test("fixture-gone")).toBe(true);
    expect(pattern.test("other-provider/fixture-gone")).toBe(true);
    expect(pattern.test("fixture-gone-mini")).toBe(false);
  });
});

describe("the index", () => {
  const index = { schemaVersion: 1, revision: 3, news: null, providers: ["fixture-provider"] };

  it("refuses a schema version this runtime does not read", () => {
    expect(readIndexSource({ ...index, schemaVersion: 2 })).toMatchObject({ ok: false });
    expect(readIndexSource(index)).toMatchObject({ ok: true });
  });

  it("names each published provider file by its own hash", () => {
    const files = new Map<string, unknown>([["fixture-provider", providerFile()]]);
    const published = buildPublishedCatalogue(index, files);
    const [entry] = published.index.providers;
    expect(entry?.sha256).toBe(sha256Hex(canonicalJson(providerFile())));
    expect(entry?.url).toBe(publishedProviderFileName("fixture-provider", entry.sha256));
    expect(entry?.url).toMatch(/^fixture-provider\.[0-9a-f]{16}\.json$/);
    expect(readPublishedIndex(JSON.parse(published.indexBytes))).toMatchObject({ ok: true });
    const tampered = { ...published.index, providers: [{ ...entry, url: "fixture-provider.0000000000000000.json" }] };
    expect(readPublishedIndex(tampered)).toMatchObject({ ok: false });
  });
});

describe("the kind blocks", () => {
  // Synthetic rows, one block per kind, as a provider's non-chat models are held.
  const speechRow = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: `Fixture ${id}`,
    price: { perMillionCharacters: 15 },
    ...extra,
  });
  function block<T>(models: T[], extra: Record<string, unknown> = {}) {
    return { models, superseded: {}, removed: [], disabled: [], ...extra };
  }
  const allKinds = () => ({
    speech: block([speechRow("speech-a", { defaultFor: ["speech"], voices: ["v1"], instructions: true })]),
    transcription: block([
      {
        id: "stt-live",
        name: "Live",
        realtime: true,
        defaultFor: ["realtime-transcription"],
        price: { perMinute: 0.01 },
      },
    ]),
    realtime: block([{ id: "rt-a", name: "Realtime", voices: ["v1"], price: { audioInput: 32, audioOutput: 64 } }]),
    embedding: block([
      {
        id: "embed-a",
        name: "Embed",
        input: ["text", "image"],
        dimensions: 1536,
        dimensionOptions: [768, 1536],
        maxInputTokens: 8192,
        taskTypes: true,
        price: { textInput: 0.02 },
      },
    ]),
  });

  it("accepts every kind beside the chat half, and carries the blocks through", () => {
    const result = read(providerFile(allKinds()));
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.speech?.models.map((row) => row.id)).toEqual(["speech-a"]);
    expect(result.ok && result.value.embedding?.models[0]?.dimensions).toBe(1536);
  });

  it("accepts a provider with no chat models and so no recommended row", () => {
    expect(errorsOf(providerFile({ models: [], superseded: {}, removed: [], ...allKinds() }))).toEqual([]);
  });

  it("refuses a field a kind does not have, and a missing required fact", () => {
    expect(errorsOf(providerFile({ speech: block([speechRow("a", { realtime: true })]) }))).toEqual([
      'fixture-provider.speech.models[0] (a): unknown field "realtime"',
    ]);
    expect(errorsOf(providerFile({ speech: { models: [] } }))).toEqual([
      'fixture-provider.speech: missing "superseded"',
      'fixture-provider.speech: missing "removed"',
      'fixture-provider.speech: missing "disabled"',
      "fixture-provider.speech.disabled must be an array",
      "fixture-provider.speech.superseded must be an object of id -> successor id",
      "fixture-provider.speech.removed must be an array",
    ]);
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["speech", { id: "a", name: "A" }, 'missing "price"'],
      ["transcription", { id: "a", name: "A", price: { perMinute: 1 } }, 'missing "realtime"'],
      ["realtime", { id: "a", name: "A", price: { perMinute: 1 } }, 'missing "voices"'],
      ["embedding", { id: "a", name: "A", price: { textInput: 1 }, input: ["text"] }, 'missing "dimensions"'],
    ];
    for (const [kind, row, expected] of cases) {
      expect(errorsOf(providerFile({ [kind]: block([row]) })).join("\n"), kind).toContain(expected);
    }
  });

  it("prices a kind row in named units: at least one rate, each known and not negative", () => {
    const errors = (price: unknown) => errorsOf(providerFile({ speech: block([speechRow("a", { price })]) }));
    expect(errors({})[0]).toContain("fixture-provider.speech.models[0] (a).price names no rate");
    expect(errors({ perSecond: 1 })).toContain(
      'fixture-provider.speech.models[0] (a).price: unknown field "perSecond"',
    );
    expect(errors({ perMinute: -1 })).toEqual([
      "fixture-provider.speech.models[0] (a).price.perMinute must be a number of at least 0",
    ]);
    expect(errors({ textInput: 0.6, audioOutput: 12 })).toEqual([]);
  });

  it("keeps each purpose to its own kind, and chat purposes to chat rows", () => {
    const wrongBlock = { transcription: block([{ ...allKinds().transcription.models[0], defaultFor: ["speech"] }]) };
    expect(errorsOf(providerFile(wrongBlock))).toEqual([
      'fixture-provider.transcription.models[0] (stt-live).defaultFor[0] must be one of transcription, realtime-transcription, not "speech"',
    ]);
    expect(errorsOf(providerFile({ speech: block([speechRow("a", { defaultFor: ["web-search"] })]) }))).toEqual([
      'fixture-provider.speech.models[0] (a).defaultFor[0] must be one of speech, narration, not "web-search"',
    ]);
    const chatWithSpeech = chatRow("fixture-flagship", { recommended: true, defaultFor: ["speech"] });
    expect(errorsOf(providerFile({ models: [chatWithSpeech] }))[0]).toContain(
      'defaultFor[0] must be one of image-description, web-search, audio-description, video-description, not "speech"',
    );
  });

  it("makes a live transcription default stream, and an embedding's options hold its default length", () => {
    const fileOnly = { ...allKinds().transcription.models[0], realtime: false };
    expect(errorsOf(providerFile({ transcription: block([fileOnly]) }))).toEqual([
      "fixture-provider.transcription.models[0] (stt-live) is a default for realtime-transcription but does not stream (realtime is not true)",
    ]);
    const embed = { ...allKinds().embedding.models[0], dimensionOptions: [768, 3072] };
    expect(errorsOf(providerFile({ embedding: block([embed]) }))).toEqual([
      "fixture-provider.embedding.models[0] (embed-a).dimensionOptions must include its default dimensions 1536",
    ]);
    const unknownInput = { ...allKinds().embedding.models[0], input: ["text", "smell"] };
    expect(errorsOf(providerFile({ embedding: block([unknownInput]) }))[0]).toContain(
      'input[1] must be one of text, image, audio, video, document, not "smell"',
    );
  });

  it("holds the block's own rules: one default per purpose, successors in the block, one owner per name", () => {
    const twoDefaults = block([speechRow("a", { defaultFor: ["speech"] }), speechRow("b", { defaultFor: ["speech"] })]);
    expect(errorsOf(providerFile({ speech: twoDefaults }))).toEqual([
      "fixture-provider.speech has 2 defaults for speech: a, b",
    ]);
    const chatSuccessor = block([speechRow("a")], { superseded: { "old-voice": "fixture-flagship" } });
    expect(errorsOf(providerFile({ speech: chatSuccessor }))).toEqual([
      'superseded fixture-provider.speech/old-voice -> "fixture-flagship" is not a current fixture-provider.speech row',
    ]);
    const clash = block([speechRow("a", { otherIds: ["B"] }), speechRow("b")]);
    expect(errorsOf(providerFile({ speech: clash }))).toEqual([
      'fixture-provider.speech: "B" (an other id of fixture-provider.speech/a) is already the id of fixture-provider.speech/b',
    ]);
    const pausedDefault = block([speechRow("a")], { disabled: [speechRow("b", { defaultFor: ["narration"] })] });
    expect(errorsOf(providerFile({ speech: pausedDefault }))).toEqual([
      "fixture-provider.speech/b is disabled, so it cannot carry defaultFor; move it to a current row",
    ]);
    // A kind row may share an id with a chat row: each half is its own namespace.
    expect(errorsOf(providerFile({ speech: block([speechRow("fixture-flagship")]) }))).toEqual([]);
  });

  it("drops a kind row an older runtime is too old for BEFORE validating it", () => {
    const future = speechRow("speech-future", { minRuntimeVersion: "9.0.0", futureField: 1 });
    const result = read(providerFile({ speech: block([speechRow("a"), future]) }), "0.3.1");
    expect(result.ok && result.value.speech?.models.map((row) => row.id)).toEqual(["a"]);
    expect(errorsOf(providerFile({ speech: block([speechRow("a"), future]) }), "9.1.0").join("\n")).toContain(
      'unknown field "futureField"',
    );
  });

  it("takes voiceDetails on speech and realtime rows, for the row's own voices only", () => {
    const details = {
      v1: { gender: "neutral", accent: "British", description: "Warm and even", useCases: ["Support", "Narration"] },
    };
    const speech = block([speechRow("a", { voices: ["v1", "v2"], voiceDetails: details })]);
    const realtime = block([{ ...allKinds().realtime.models[0], voiceDetails: details }]);
    const result = read(providerFile({ speech, realtime }));
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.speech?.models[0]?.voiceDetails).toEqual(details);
    expect(result.ok && result.value.realtime?.models[0]?.voiceDetails).toEqual(details);
    // A transcription row has no voices, so no voiceDetails either.
    const transcription = block([{ ...allKinds().transcription.models[0], voiceDetails: details }]);
    expect(errorsOf(providerFile({ transcription }))).toEqual([
      'fixture-provider.transcription.models[0] (stt-live): unknown field "voiceDetails"',
    ]);
  });

  it("takes the sockets and the voice settings a speech row is served with, each a list of known members", () => {
    const at = "fixture-provider.speech.models[0] (a)";
    const facts = { sockets: ["text-to-dialogue"], voiceSettings: ["stability", "similarity_boost"] };
    const result = read(providerFile({ speech: block([speechRow("a", facts)]) }));
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.speech?.models[0]).toMatchObject(facts);
    // Empty is a fact: no socket, no setting. Absent is unknown.
    const empty = read(providerFile({ speech: block([speechRow("a", { sockets: [], voiceSettings: [] })]) }));
    expect(empty.ok ? [] : empty.errors).toEqual([]);
    const errors = (fields: Record<string, unknown>) =>
      errorsOf(providerFile({ speech: block([speechRow("a", fields)]) }));
    expect(errors({ sockets: ["http"] })).toEqual([
      `${at}.sockets[0] must be one of text-to-speech, text-to-dialogue, not "http"`,
    ]);
    expect(errors({ sockets: ["text-to-speech", "text-to-speech"] })).toEqual([`${at}.sockets repeats a member`]);
    expect(errors({ voiceSettings: "stability" })).toEqual([`${at}.voiceSettings must be an array`]);
    expect(errors({ voiceSettings: ["similarityBoost"] })).toEqual([
      `${at}.voiceSettings[0] must be one of stability, similarity_boost, style, use_speaker_boost, speed, not "similarityBoost"`,
    ]);
    // Only a speech row is served over a speech socket.
    const transcription = block([{ ...allKinds().transcription.models[0], sockets: ["text-to-speech"] }]);
    expect(errorsOf(providerFile({ transcription }))).toEqual([
      'fixture-provider.transcription.models[0] (stt-live): unknown field "sockets"',
    ]);
  });

  it("holds each voice's facts to what the provider can state: a known gender, text, and a list of use cases", () => {
    const at = "fixture-provider.speech.models[0] (a)";
    const errors = (voiceDetails: unknown, voices: unknown = ["v1"]) =>
      errorsOf(providerFile({ speech: block([speechRow("a", { voices, voiceDetails })]) }));
    expect(errors({ v9: { accent: "British" } })).toEqual([
      `${at}.voiceDetails.v9 names a voice that is not in ${at}.voices`,
    ]);
    // A speech row whose voices are the account's own lists none to describe.
    const noVoices = block([speechRow("a", { voiceDetails: { v1: { accent: "British" } } })]);
    expect(errorsOf(providerFile({ speech: noVoices }))).toEqual([
      `${at}.voiceDetails.v1 names a voice that is not in ${at}.voices`,
    ]);
    expect(errors({ v1: {} })).toEqual([`${at}.voiceDetails.v1 states nothing; leave the voice out instead`]);
    expect(errors({ v1: { gender: "other" } })).toEqual([
      `${at}.voiceDetails.v1.gender must be one of female, male, neutral, not "other"`,
    ]);
    expect(errors({ v1: { accent: " British" } })).toEqual([
      `${at}.voiceDetails.v1.accent must be a non-empty string without surrounding space`,
    ]);
    expect(errors({ v1: { description: "" } })).toEqual([
      `${at}.voiceDetails.v1.description must be a non-empty string without surrounding space`,
    ]);
    expect(errors({ v1: { useCases: [] } })).toEqual([
      `${at}.voiceDetails.v1.useCases must be a non-empty list of strings without surrounding space`,
    ]);
    expect(errors({ v1: { useCases: ["Support", "Support"] } })).toEqual([
      `${at}.voiceDetails.v1.useCases repeats a value`,
    ]);
    expect(errors({ v1: { age: "young" } })).toEqual([`${at}.voiceDetails.v1: unknown field "age"`]);
    expect(errors(["v1"])).toEqual([`${at}.voiceDetails must be an object keyed by voice id`]);
    expect(errors({ v1: "British" })).toEqual([`${at}.voiceDetails.v1 must be an object`]);
  });

  it("takes the audio and video description purposes only on a chat row that dispatches", () => {
    for (const purpose of ["audio-description", "video-description"]) {
      const row = chatRow("fixture-flagship", { recommended: true, defaultFor: [purpose] });
      expect(errorsOf(providerFile({ models: [row] })), purpose).toEqual([]);
      const { api: _api, ...noApi } = row as Record<string, unknown>;
      expect(errorsOf(providerFile({ models: [noApi] })), purpose).toContain(
        `fixture-provider.models[0] (fixture-flagship) is a default for ${purpose} but has no api to be sent on`,
      );
    }
  });
});

describe("the links block", () => {
  // Synthetic links on the reserved .example domain: this suite pins the format, not any provider's pages.
  const links = {
    models: "https://docs.fixture.example/models",
    pricing: "https://docs.fixture.example/pricing",
    deprecations: "https://docs.fixture.example/deprecations",
    changelog: "https://docs.fixture.example/changelog",
    docs: "https://docs.fixture.example/api",
    status: "https://status.fixture.example/",
    keys: "https://console.fixture.example/keys",
    terms: "https://fixture.example/terms/api",
    dataUse: "https://docs.fixture.example/your-data",
    subscriptionTerms: "https://fixture.example/terms/consumer",
    subscriptionDataUse: "https://fixture.example/privacy/consumer",
    modelsEndpoint: { url: "https://api.fixture.example/v1/models", auth: "none" },
  };

  it("accepts every link, and a file without the block has none", () => {
    const result = read(providerFile({ links }));
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.links).toEqual(links);
    const plain = read(providerFile());
    expect(plain.ok ? Object.keys(plain.value) : []).not.toContain("links");
    for (const auth of ["none", "key", "sign-in"]) {
      expect(errorsOf(providerFile({ links: { modelsEndpoint: { ...links.modelsEndpoint, auth } } })), auth).toEqual(
        [],
      );
    }
  });

  it("refuses a link it does not know, and an empty block", () => {
    expect(errorsOf(providerFile({ links: { ...links, billing: "https://fixture.example/billing" } }))).toEqual([
      'fixture-provider.links: unknown field "billing"',
    ]);
    expect(errorsOf(providerFile({ links: {} }))).toEqual(["fixture-provider.links is empty; leave it out instead"]);
    expect(errorsOf(providerFile({ links: "https://fixture.example/" }))).toEqual([
      "fixture-provider.links must be an object",
    ]);
  });

  it("takes only an absolute https URL, with no spaces, no user name or password, and at most 500 characters", () => {
    const errors = (value: unknown) => errorsOf(providerFile({ links: { status: value } }));
    expect(errors("https://status.fixture.example/incidents?page=2#latest")).toEqual([]);
    expect(errors("http://status.fixture.example/")).toEqual(["fixture-provider.links.status must be an https URL"]);
    expect(errors("javascript:alert(1)")).toEqual(["fixture-provider.links.status must be an https URL"]);
    expect(errors("/status")).toEqual(["fixture-provider.links.status must be an absolute https URL"]);
    expect(errors("https://user:secret@status.fixture.example/")).toEqual([
      "fixture-provider.links.status must not carry a user name or password",
    ]);
    const shape = "fixture-provider.links.status must be an https URL of at most 500 characters, with no spaces";
    expect(errors("https://status.fixture.example/a page")).toEqual([shape]);
    expect(errors(`https://status.fixture.example/${"a".repeat(500)}`)).toEqual([shape]);
    expect(errors("")).toEqual([shape]);
    expect(errors(42)).toEqual([shape]);
  });

  it("takes a subscription link only beside the plain one, which is the API key account's", () => {
    expect(errorsOf(providerFile({ links: { subscriptionTerms: links.subscriptionTerms } }))).toEqual([
      "fixture-provider.links.subscriptionTerms needs terms beside it (the API key account's)",
    ]);
    expect(errorsOf(providerFile({ links: { terms: links.terms, subscriptionDataUse: links.dataUse } }))).toEqual([
      "fixture-provider.links.subscriptionDataUse needs dataUse beside it (the API key account's)",
    ]);
    // The plain link needs no subscription one.
    expect(errorsOf(providerFile({ links: { terms: links.terms, dataUse: links.dataUse } }))).toEqual([]);
  });

  it("holds the models endpoint to exactly a url and a known auth", () => {
    const errors = (modelsEndpoint: unknown) => errorsOf(providerFile({ links: { modelsEndpoint } }));
    expect(errors({ url: "https://api.fixture.example/v1/models" })).toEqual([
      'fixture-provider.links.modelsEndpoint: missing "auth"',
    ]);
    expect(errors({ url: "https://api.fixture.example/v1/models", auth: "token" })).toEqual([
      'fixture-provider.links.modelsEndpoint.auth must be one of none, key, sign-in, not "token"',
    ]);
    expect(errors({ url: "http://api.fixture.example/v1/models", auth: "key" })).toEqual([
      "fixture-provider.links.modelsEndpoint.url must be an https URL",
    ]);
    expect(errors({ url: "https://api.fixture.example/v1/models", auth: "key", header: "x-api-key" })).toEqual([
      'fixture-provider.links.modelsEndpoint: unknown field "header"',
    ]);
    expect(errors("https://api.fixture.example/v1/models")).toEqual([
      "fixture-provider.links.modelsEndpoint must be an object of url and auth",
    ]);
  });
});

describe("a row's page, shutdown date and knowledge cutoff", () => {
  const row = (extra: Record<string, unknown>) =>
    providerFile({ models: [chatRow("fixture-flagship", { recommended: true, ...extra })] });
  const at = "fixture-provider.models[0] (fixture-flagship)";

  it("accepts a page, an announced shutdown date and a knowledge cutoff by month or by day", () => {
    const facts = {
      docs: "https://docs.fixture.example/models/fixture-flagship",
      releasedAt: "2026-03-01",
      retiresOn: "2027-01-20",
    };
    for (const knowledgeCutoff of ["2025-11", "2025-11-30"]) {
      const result = read(row({ ...facts, knowledgeCutoff }));
      expect(result.ok ? [] : result.errors, knowledgeCutoff).toEqual([]);
      expect(result.ok && result.value.models[0], knowledgeCutoff).toMatchObject({ ...facts, knowledgeCutoff });
    }
  });

  it("refuses a page that is not an https URL", () => {
    expect(errorsOf(row({ docs: "http://docs.fixture.example/m" }))).toEqual([`${at}.docs must be an https URL`]);
  });

  it("refuses a shutdown date that is not on the calendar, or not after the release", () => {
    for (const retiresOn of ["2027-02-30", "2027-13-01", "20 Jan 2027", "2027-01"]) {
      expect(errorsOf(row({ retiresOn })), retiresOn).toEqual([`${at}.retiresOn must be a calendar date YYYY-MM-DD`]);
    }
    expect(errorsOf(row({ releasedAt: "2026-03-01", retiresOn: "2026-03-01" }))).toEqual([
      `${at}.retiresOn 2026-03-01 must come after its releasedAt 2026-03-01`,
    ]);
  });

  it("refuses a release date that is not on the calendar, which Date.parse alone would roll over", () => {
    for (const releasedAt of ["2026-02-30", "2026-04-31", "2026-13-01"]) {
      expect(errorsOf(row({ releasedAt })), releasedAt).toEqual([`${at}.releasedAt must be an ISO date YYYY-MM-DD`]);
    }
    expect(errorsOf(row({ releasedAt: "2024-02-29" }))).toEqual([]);
  });

  it("refuses a knowledge cutoff that is not a month or a calendar date", () => {
    for (const knowledgeCutoff of ["2025-13", "2025-02-30", "late 2025", "2025"]) {
      expect(errorsOf(row({ knowledgeCutoff })), knowledgeCutoff).toEqual([
        `${at}.knowledgeCutoff must be a month YYYY-MM or a calendar date YYYY-MM-DD`,
      ]);
    }
  });

  it("gives a kind row a page and a shutdown date, and no knowledge cutoff", () => {
    const speech = (extra: Record<string, unknown>) =>
      providerFile({
        speech: {
          models: [{ id: "speech-a", name: "Fixture speech-a", price: { perMillionCharacters: 15 }, ...extra }],
          superseded: {},
          removed: [],
          disabled: [],
        },
      });
    const kindAt = "fixture-provider.speech.models[0] (speech-a)";
    expect(errorsOf(speech({ docs: "https://docs.fixture.example/models/speech-a", retiresOn: "2027-02-26" }))).toEqual(
      [],
    );
    expect(errorsOf(speech({ retiresOn: "2027-02-30" }))).toEqual([
      `${kindAt}.retiresOn must be a calendar date YYYY-MM-DD`,
    ]);
    expect(errorsOf(speech({ releasedAt: "2026-02-30" }))).toEqual([
      `${kindAt}.releasedAt must be an ISO date YYYY-MM-DD`,
    ]);
    expect(errorsOf(speech({ docs: "ftp://docs.fixture.example/" }))).toEqual([`${kindAt}.docs must be an https URL`]);
    expect(errorsOf(speech({ knowledgeCutoff: "2025-11" }))).toEqual([`${kindAt}: unknown field "knowledgeCutoff"`]);
  });
});

describe("checkRetirements (the publish gate's --as-of rule)", () => {
  const files = [
    {
      provider: "fixture-provider",
      models: [
        chatRow("fixture-flagship", { retiresOn: "2027-01-20" }),
        chatRow("fixture-small", { retiresOn: "2027-03-01" }),
        chatRow("fixture-lasting"),
      ],
      transcription: {
        models: [
          { id: "stt-a", name: "Fixture stt-a", realtime: true, price: { perMinute: 1 }, retiresOn: "2027-02-26" },
        ],
        superseded: {},
        removed: [],
        disabled: [],
      },
    },
  ] as unknown as Parameters<typeof checkRetirements>[0];

  it("refuses a current row, chat or kind, on or past its shutdown date, and names one within 30 days", () => {
    expect(checkRetirements(files, "2027-01-20")).toEqual({
      problems: [
        "fixture-provider/fixture-flagship retires on 2027-01-20, on or before 2027-01-20, and is still a current row: supersede, remove or disable it",
      ],
      notices: [],
    });
    expect(checkRetirements(files, "2027-01-31").notices).toEqual([
      "fixture-provider/fixture-small retires on 2027-03-01",
      "fixture-provider.transcription/stt-a retires on 2027-02-26",
    ]);
    expect(checkRetirements(files, "2027-02-27").problems).toEqual([
      "fixture-provider/fixture-flagship retires on 2027-01-20, on or before 2027-02-27, and is still a current row: supersede, remove or disable it",
      "fixture-provider.transcription/stt-a retires on 2027-02-26, on or before 2027-02-27, and is still a current row: supersede, remove or disable it",
    ]);
    expect(checkRetirements(files, "2027-02-27").notices).toEqual([
      "fixture-provider/fixture-small retires on 2027-03-01",
    ]);
  });

  it("says nothing well before any shutdown date", () => {
    expect(checkRetirements(files, "2026-09-24")).toEqual({ problems: [], notices: [] });
  });

  it("refuses an as-of date that is not on the calendar", () => {
    expect(() => checkRetirements(files, "2027-02-30")).toThrow("the as-of date must be a calendar date YYYY-MM-DD");
  });
});

describe("included: Player One's own provider", () => {
  const voiceOnly = (extra: Record<string, unknown> = {}) =>
    providerFile({
      models: [],
      superseded: {},
      removed: [],
      transcription: {
        models: [{ id: "stt-a", name: "Fixture stt-a", realtime: false, price: { perHour: 0 } }],
        superseded: {},
        removed: [],
        disabled: [],
      },
      ...extra,
    });

  it("is kept on a provider with no chat rows, and published as it is", () => {
    const result = read(voiceOnly({ included: true }));
    expect(result.ok && result.value.included).toBe(true);
    const without = read(voiceOnly());
    expect(without.ok && "included" in without.value).toBe(false);
  });

  it("is only ever true", () => {
    expect(errorsOf(voiceOnly({ included: false }))).toEqual(["fixture-provider.included must be true, or left out"]);
    expect(errorsOf(voiceOnly({ included: "yes" }))).toEqual(["fixture-provider.included must be true, or left out"]);
  });

  it("is refused on a provider that serves chat rows, current or paused, so an included account never serves chat", () => {
    const message =
      "fixture-provider is included with Player One, so it serves no chat rows: its models and disabled stay empty";
    expect(errorsOf(providerFile({ included: true }))).toContain(message);
    expect(errorsOf(voiceOnly({ included: true, disabled: [chatRow("fixture-paused")] }))).toContain(message);
  });
});

describe("planWords", () => {
  const words = {
    label: "This account has a paid plan",
    on: "Included credits first.",
    off: "Each use is charged.",
    fact: "Paid plan",
    answeredOn: "on a paid plan",
    answeredOff: "no paid plan",
    asks: "has a paid plan",
  };
  const file = (account: Record<string, unknown>) => providerFile({ account: { billingNote: "A note.", ...account } });
  const at = "fixture-provider.account.planWords";

  it("are read beside either form of the question", () => {
    for (const asked of [{ accountPlan: true }, { plan: "always", planUnlessDeclined: true }]) {
      const result = read(file({ ...asked, planWords: words }));
      expect(result.ok ? result.value.account?.planWords : result.errors).toEqual(words);
    }
  });

  it("are refused in part, too long, on two lines, or where nobody is asked", () => {
    const { asks: _asks, ...part } = words;
    expect(errorsOf(file({ accountPlan: true, planWords: part }))).toEqual([`${at}: missing "asks"`]);
    for (const label of ["x".repeat(161), "two\nlines", " "]) {
      expect(errorsOf(file({ accountPlan: true, planWords: { ...words, label } }))).toEqual([
        `${at}.label must be one line of plain text, 160 characters at most`,
      ]);
    }
    expect(errorsOf(file({ plan: "always", planWords: words }))).toEqual([
      `${at} word a question this provider's accounts are not asked`,
    ]);
  });
});

describe("planUnlessDeclined", () => {
  const account = (extra: Record<string, unknown>) => providerFile({ account: extra });

  it('qualifies plan "always": on a plan unless an account declines it', () => {
    const result = read(account({ plan: "always", planUnlessDeclined: true }));
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value.account).toEqual({ plan: "always", planUnlessDeclined: true });
  });

  it('is refused without plan "always", and when not true', () => {
    expect(errorsOf(account({ planUnlessDeclined: true }))).toEqual([
      'fixture-provider.account.planUnlessDeclined needs plan "always", the answer it lets an account decline',
    ]);
    expect(errorsOf(account({ plan: "oauth", planUnlessDeclined: true }))).toEqual([
      'fixture-provider.account.planUnlessDeclined needs plan "always", the answer it lets an account decline',
    ]);
    expect(errorsOf(account({ plan: "always", planUnlessDeclined: false }))).toEqual([
      "fixture-provider.account.planUnlessDeclined must be true (leave it out otherwise)",
    ]);
  });

  it("goes with a plan kind a lenient read does not know, so the provider reads as per token", () => {
    const result = readProviderFile(account({ plan: "future-kind", planUnlessDeclined: true }), {
      provider: "fixture-provider",
      lenient: true,
    });
    expect(result.ok ? [] : result.errors).toEqual([]);
    expect(result.ok && result.value).not.toHaveProperty("account");
  });
});
