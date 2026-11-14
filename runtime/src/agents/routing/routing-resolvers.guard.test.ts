import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { codeOf, codeOfFile, RUNTIME_ROOT, sourceFilesIn } from "../../../test/helpers/source-tree.js";

/**
 * One rule, two resolvers (the routing experience, section 05; routable model
 * lists, phase 8). Whether a row may be used automatically for a kind is the
 * canon's rule (`canon/model-routability.ts`, `canon/account-routability.ts`),
 * and the order is chosen by `resolveRoute` (`router.ts`) for chat and by the
 * kind resolver (`kind-resolver.ts`, fed by each kind's row builder) for every
 * other kind. This reads every source file of the runtime and its extensions
 * and fails when a part, outside those:
 *
 * - orders providers or models for a kind, with one of the tree's ordering
 *   primitives (the catalogue's chains and rankings, the subscription step,
 *   the endpoints' and the search plugins' orders, the bare-id provider pick);
 * - picks an account, or a key for one, without naming the kind it picks for
 *   (`routableFor`, a `kind`, `onPurpose` or `automatic`, or a `use` handed
 *   on) or the account itself (`profileId`);
 * - computes a verdict of its own, by testing a set of kept-out models or
 *   providers, or by reading the raw switches and kept-out sets that only the
 *   judges hand to the canon.
 *
 * Each file that does one by a rule of its own is named below, beside the
 * rule, and each rule says which kind of exception it is: `resolver` (the two
 * resolvers, a kind's row builder, or a judge that hands the canon its facts),
 * `not a choice` (it lists, labels or reports, and nothing runs on what it
 * reads), `on purpose` (the operator or the call named it), or `4.0.30` (a path
 * the audit left for the next release, chosen outside the rule until then:
 * `private-repo/1p/plans/routable-model-lists/details/routing-centralisation-audit-2026-11-14.md`).
 * A file that no longer does what its entry says fails the test too, so the
 * list cannot hide a new one. Comments may name anything.
 *
 * A pick through an aliased import, or a primitive called by another name, is
 * not seen: the patterns are the names the tree uses.
 *
 * Paths the audit left for 4.0.30 that no pattern here can see, because they
 * choose by a setting or a fixed provider rather than through a primitive:
 * `llm-task`'s default model (row 37), the voice-call plugin's reply model (47),
 * which search plugins load (59), `models set` for the kinds without lists
 * (97), rotation reading any account in use as the user's own (21) and helper
 * jobs pinning the decision model (33, 54).
 */

const CATEGORIES = ["resolver", "not a choice", "on purpose", "4.0.30"] as const;
type Category = (typeof CATEGORIES)[number];
type Allowed = ReadonlyMap<string, `${Category}: ${string}`>;

/** The tree's ordering primitives: each builds or applies an order of providers or models for a kind. */
const ORDERS =
  /\b(?:curated\w*(?:Chain|ForRole|Fallbacks|FallbackChain)|orderSubscriptionsFirst|orderEndpointsByOperator|autoProvidersInRoutingOrder|IMPLICIT_DEFAULT_PREFERRED_PROVIDERS|sortWebSearchProviders\w*|resolveBareModelRef)\b/;

/** The calls that pick an account, or a key for one, for a call. */
const ACCOUNT_PICKS =
  /\b(resolveAuthProfileOrder|selectAuthProfile|resolveApiKeyForProvider|getApiKeyForModel|resolveProviderAccess|resolveVoiceConnection|resolveWebToolConnection|resolveModelRuntimeApiKey)\s*(?:<[^<>()]*>)?\s*(?:\?\.)?\(/g;

/** What names a pick's kind (or hands on a use that does, `...use`, `...params.sttUse`), or names its account. */
const NAMES_ITS_KIND = /\b(?:routableFor|kind|onPurpose|automatic|profileId|use)\b|\.\.\.[\w.]*\b\w+Use\b/;

/**
 * A verdict computed outside the canon: a test of a set or list of kept-out rows, or a read of the raw sets only the
 * judges and the kinds' row builders hand on (chat's switches and kept-out providers, a kind's stored lists).
 */
const VERDICTS =
  /\b\w*(?:[Nn]otRoutable|[Kk]eptOut)\w*\??\.(?:has|includes|some)\(|\b(?:readNotRoutableModelKeys|readAllowedModelKeys|readModelSwitches|readChatModelSwitches|resolveKeptOutProviders|readKindLists)\b/;

const ORDERING: Allowed = new Map([
  ["src/agents/routing/router.ts", "resolver: resolveRoute, chat's resolver"],
  ["src/catalog/curated-models.ts", "resolver: the catalogue's default orders, which the two resolvers read"],
  ["src/canon/provider-preference.ts", "resolver: the subscription step, the canon's order that resolveRoute takes"],
  ["src/agents/model-fallback.ts", "resolver: the walk takes resolveRoute's own subscription step again for a pin"],
  [
    "src/agents/auto-model/run.ts",
    "resolver: Auto's candidates in resolveRoute's provider order, each asked of the rule",
  ],
  [
    "src/agents/auto-model/available.ts",
    "resolver: whether Auto has a model to choose, asked as Auto's candidates are",
  ],
  ["src/image-generation/image-kind.ts", "resolver: making images' rows for the kind resolver"],
  ["src/agents/tools/pdf-kind.ts", "resolver: reading PDFs' rows for the kind resolver"],
  ["src/judge/service.ts", "resolver: decision models' rows for the kind resolver"],
  ["src/web-search/runtime.ts", "resolver: web search's rows for the kind resolver, in the plugins' declared order"],
  ["src/plugins/web-search-providers.shared.ts", "resolver: the search plugins' declared default order"],
  ["src/plugins/web-search-providers.ts", "resolver: the search plugins, handed over in their declared order"],
  ["src/plugins/web-search-providers.runtime.ts", "resolver: the search plugins, handed over in their declared order"],
  ["src/image-generation/runtime.ts", "not a choice: names the catalogue's first image model in an error's example"],
  ["src/gateway/server-methods/model-purposes.ts", "not a choice: the pages' rows, from the orders the resolver reads"],
  [
    "src/agents/harness-model.ts",
    "on purpose: a harness runs on the provider chosen for it; its model is asked of the rule",
  ],
  ["src/agents/kimi-harness-config.ts", "on purpose: Kimi's harness runs on Kimi; its model is asked of the rule"],
  [
    "src/judge/judgement-providers.ts",
    "4.0.30: the decisions endpoints' order is applied before the resolver (row 53)",
  ],
  [
    "src/judge/decisions-endpoints.ts",
    "4.0.30: the decisions endpoints' order by the operator's provider order (row 53)",
  ],
  ["src/commands/onboard-search.ts", "4.0.30: the setup wizard's own search order, written to its setting (row 60)"],
  ["src/agents/model-selection.ts", "4.0.30: a bare model id takes its provider by the provider order (row 49)"],
  [
    "src/cron/isolated-agent/model-selection.ts",
    "4.0.30: a scheduled job's floor takes a bare id's provider (rows 41, 49)",
  ],
]);

const PICKING: Allowed = new Map([
  ["src/agents/providers/provider-access.ts", "resolver: the seam, which judges the place for its use's kind itself"],
  ["src/agents/model-auth.ts", "not a choice: whether a provider has any usable credential at all"],
  ["src/agents/claude-cli-provision.ts", "resolver: Claude Code's sign-in, judged for chat on the order it reads"],
  ["src/agents/harness-login/claude.ts", "resolver: Claude Code's next sign-in must be used automatically for chat"],
  ["src/agents/model-auth-label.ts", "not a choice: the label of the account a model would use, for display"],
  ["src/agents/session-model-authority.ts", "not a choice: whether a provider has any account at all"],
  ["src/auto-reply/reply/directive-handling.auth.ts", "not a choice: /model's status lists a provider's accounts"],
  ["src/commands/auth-choice.apply.api-key-providers.ts", "not a choice: the CLI's setup finds the account it set up"],
  ["src/commands/models/list.probe.ts", "not a choice: the CLI's probe tests each account it lists"],
  ["src/commands/onboard-non-interactive/api-keys.ts", "not a choice: onboarding checks for an account it imports"],
  ["src/infra/clawhub.ts", "not a choice: ClawHub's own token, which is no model provider's"],
  ["src/infra/provider-usage.auth.ts", "not a choice: the usage meters read each account's usage"],
  ["src/vault/migration/auth-profiles.ts", "not a choice: the Vault's migration walks every account"],
  ["src/vault/migration/provider-credentials.ts", "not a choice: the Vault's migration walks every account"],
  ["src/agents/providers/discovery-cache.ts", "on purpose: a custom connection's own model list, on its own account"],
  ["src/commands/models/scan.ts", "on purpose: the CLI's OpenRouter scan, on the OpenRouter connection"],
  ["src/gateway/server-methods/voice.ts", "on purpose: the ElevenLabs voice check, on the connection the page names"],
  ["src/voice/provider-voices.ts", "on purpose: a provider's voice list, on the connection that names it"],
  ["src/voice/setup-tool.ts", "on purpose: voice_setup reads the ElevenLabs account the operator connected"],
  ["src/memory/embedding-probe.ts", "resolver: memory search's seam for its tests, which hands on its caller's use"],
  ["src/memory/embeddings-ollama.ts", "on purpose: Ollama's own key, for the provider memory search already chose"],
  ["src/agents/tools/web-fetch.ts", "4.0.30: web_fetch's Firecrawl step takes any Firecrawl account, with no kind"],
  ["extensions/tavily/src/tavily-search-tool.ts", "4.0.30: a named Tavily tool takes any Tavily account, with no kind"],
  ["extensions/tavily/src/tavily-extract-tool.ts", "4.0.30: a named Tavily tool takes any Tavily account, with no kind"],
  ["extensions/firecrawl/src/firecrawl-search-tool.ts", "4.0.30: a named Firecrawl tool takes any account, with no kind"],
  ["extensions/firecrawl/src/firecrawl-scrape-tool.ts", "4.0.30: a named Firecrawl tool takes any account, with no kind"],
  ["extensions/telegram/src/sticker-cache.ts", "4.0.30: sticker descriptions try the chat model's key first (row 71)"],
  ["extensions/voice-call/src/webhook.ts", "4.0.30: telephony's transcription is fixed to OpenAI (row 86)"],
  ["extensions/memory-lancedb/index.ts", "4.0.30: the LanceDB memory plugin is fixed to OpenAI (row 93)"],
]);

const JUDGING: Allowed = new Map([
  ["src/agents/routing/store.ts", "resolver: the store the switches live in"],
  ["src/agents/routing/router.ts", "resolver: resolveRoute reads the switches once and hands them to the canon"],
  ["src/agents/routing/chat-row-routability.ts", "resolver: chat's one judge, which hands the canon its facts"],
  ["src/agents/routing/kept-out-providers.ts", "resolver: the account level for chat, through the one reader"],
  ["src/agents/routing/kind-sources.ts", "resolver: a kind's stored lists, handed to the kind resolver"],
  ["src/judge/service.ts", "resolver: decision models' stored lists, handed to the kind resolver"],
  ["src/web-search/search-kind.ts", "resolver: web search's stored lists, handed to the kind resolver"],
  ["src/gateway/kind-lists-seed.ts", "not a choice: the boot seed writes an old pick first in a kind's order"],
  ["src/tts/tts.ts", "not a choice: /tts provider writes the order, after asking the resolver's answer"],
  ["src/agents/not-routable-annotation.ts", "resolver: models.list's marks, each asked of the canon"],
  [
    "src/gateway/server-methods/routing.ts",
    "not a choice: routing.get reports the switches; the chain gate takes them",
  ],
  [
    "src/gateway/server-methods/routing-kind-lists.ts",
    "not a choice: reports a kind's switches, refuses an agent's lift",
  ],
  ["src/migrations/2026-11-14-account-places-per-kind.ts", "not a choice: the 4.0.29 upgrade's frozen reading"],
  ["src/agents/routing/diagnostics-not-routable.ts", "4.0.30: the chain write gate tests the blocked set itself"],
]);

/** Every source file the guard reads, the canon's own excepted: the canon is where the rule lives. */
const FILES = [...sourceFilesIn("src"), ...sourceFilesIn("extensions")];
const READ = FILES.filter((file) => !file.startsWith("src/canon/") || file === "src/canon/provider-preference.ts");

/** Each file's code, read once for every reader. */
const CODE = new Map<string, string>();
function codeOfRead(file: string): string {
  let code = CODE.get(file);
  if (code === undefined) {
    code = codeOfFile(file);
    CODE.set(file, code);
  }
  return code;
}

/** The argument text of the call whose `(` ends at `open`, to its matching `)`. */
function argumentsAt(code: string, open: number): string {
  let depth = 1;
  let at = open;
  while (at < code.length && depth > 0) {
    const char = code[at];
    if (char === "(" || char === "[" || char === "{") {
      depth += 1;
    } else if (char === ")" || char === "]" || char === "}") {
      depth -= 1;
    }
    at += 1;
  }
  return code.slice(open, at - 1);
}

/** The code with every string's contents taken out, so a bracket or a word inside a string is neither. */
function withoutStrings(code: string): string {
  return code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, '""');
}

/** The account picks in this code that name neither their kind nor their account (a definition is no pick). */
function unnamedPicks(source: string): string[] {
  const code = withoutStrings(source);
  const found: string[] = [];
  for (const match of code.matchAll(ACCOUNT_PICKS)) {
    const at = match.index ?? 0;
    const before = code.slice(Math.max(0, at - 10), at);
    if (/function\s*$/.test(before)) {
      continue;
    }
    if (!NAMES_ITS_KIND.test(argumentsAt(code, at + match[0].length))) {
      found.push(match[1]);
    }
  }
  return found;
}

const READERS: ReadonlyArray<{ name: string; finds: (code: string) => boolean; allowed: Allowed }> = [
  { name: "orders providers or models for a kind", finds: (code) => ORDERS.test(code), allowed: ORDERING },
  {
    name: "picks an account without naming its kind",
    finds: (code) => unnamedPicks(code).length > 0,
    allowed: PICKING,
  },
  { name: "computes a verdict outside the canon", finds: (code) => VERDICTS.test(code), allowed: JUDGING },
];

describe("the two resolvers and the one rule", () => {
  it("reads the whole tree", () => {
    expect(FILES.length).toBeGreaterThan(2000);
    expect(READ).toEqual(
      expect.arrayContaining([
        "src/agents/routing/router.ts",
        "src/agents/routing/kind-resolver.ts",
        "src/image-generation/runtime.ts",
        "extensions/telegram/src/sticker-cache.ts",
      ]),
    );
    expect(READ).not.toContain("src/canon/model-routability.ts");
  });

  for (const reader of READERS) {
    it(`finds no part outside the resolvers that ${reader.name}, but those named with their rule`, () => {
      const found = READ.filter((file) => reader.finds(codeOfRead(file)) && !reader.allowed.has(file));
      expect(found).toEqual([]);
    });

    it(`names no file that no longer ${reader.name}, so the list cannot hide a new one`, () => {
      const stale = [...reader.allowed.keys()].filter(
        (file) => !fs.existsSync(path.join(RUNTIME_ROOT, file)) || !reader.finds(codeOfRead(file)),
      );
      expect(stale).toEqual([]);
    });
  }

  it("gives every exception one of the four kinds of rule", () => {
    for (const reader of READERS) {
      for (const [file, rule] of reader.allowed) {
        expect(
          CATEGORIES.some((category) => rule.startsWith(`${category}: `)),
          file,
        ).toBe(true);
      }
    }
  });

  it("finds each pattern when it is there, and not when it is not, so a pass means something", () => {
    const ordering = codeOf(
      [
        "const chain = curatedMediaFallbackChain('document');",
        "const order = orderSubscriptionsFirst(candidates);",
        "// a comment may name curatedModelsForRole",
      ].join("\n"),
    );
    expect(ORDERS.test(ordering)).toBe(true);
    expect(ORDERS.test(codeOf("// curatedModelsForRole, in a comment only"))).toBe(false);

    const picks = codeOf(
      [
        "const order = resolveAuthProfileOrder({ cfg, store, provider });",
        'const access = await resolveProviderAccess({ provider, cfg, kind: "transcription", automatic: true });',
        "const key = await getApiKeyForModel({ model, cfg, profileId });",
        "const named = selectAuthProfile({ store, provider, routableFor: 'chat' });",
        "const bare = await resolveVoiceConnection(provider, { cfg });",
        "export function resolveProviderAccess(params) { return params; }",
        'const typed = selectAuthProfile<Profile>({ store, provider, label: "a ( kind" });',
        "const optional = deps.getApiKeyForModel?.({ model, cfg });",
        "const handed = await resolveProviderAccess({ ...params.use, provider, cfg });",
      ].join("\n"),
    );
    // A word or a bracket inside a string names nothing and opens nothing.
    expect(unnamedPicks(picks)).toEqual([
      "resolveAuthProfileOrder",
      "resolveVoiceConnection",
      "selectAuthProfile",
      "getApiKeyForModel",
    ]);

    const verdicts = [
      "if (notRoutableModels.has(key)) { return; }",
      "const kept = keptOutProviders?.has(provider);",
      "const blocked = readNotRoutableModelKeys();",
      "const kept = await resolveKeptOutProviders(cfg);",
      "if (lists.notRoutable.includes(row.key)) { return; }",
      "const stored = readKindLists('transcription');",
    ];
    for (const line of verdicts) {
      expect(VERDICTS.test(codeOf(line)), line).toBe(true);
    }
    expect(VERDICTS.test(codeOf("if (allowedMethods.has(method)) { return; }"))).toBe(false);
  });
});
