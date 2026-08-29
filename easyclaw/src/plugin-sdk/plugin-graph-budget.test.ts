import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * Structural guard for the core/SDK -> extension boundary.
 *
 * `channel-import-guardrails.test.ts` checks one file's imports at a time, which cannot
 * see a violation three hops away. This bundles a provider plugin entry and walks the
 * real module graph, which is how the cost actually lands: on 2026-08-13 loading
 * extensions/anthropic without activating it reached 8,618 modules and 111 MB, including
 * 232 @node-llama-cpp modules plus Skia canvas and reflink native bindings, because
 * src/config imported extensions/whatsapp and src/plugin-sdk imported extensions/discord.
 * That cost 20.7s outside vitest and 183-202s inside it, per fork, and every file in the
 * base lane paid it through the shared setup.
 *
 * This mirrors the manual recipe in dev-skills/router-coding exactly, so the test and the
 * documented measurement cannot disagree. A failure prints the shortest import chain to
 * the offending module, which names the edge directly.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const ENTRY = "extensions/anthropic/index.ts";

/** Reaching any of these from a provider entry is the defect this test exists to catch. */
const FORBIDDEN: Array<{ label: string; pattern: RegExp }> = [
  { label: "node-llama native runtime", pattern: /node-llama/i },
  { label: "reflink native binding", pattern: /@reflink\// },
  { label: "Skia/canvas rendering", pattern: /canvas-element|@napi-rs\/canvas|\bskia\b/i },
  // Not all of src/memory: sqlite.ts is a shared node:sqlite loader the vault store
  // legitimately uses. The cost is the embeddings/model-loading half.
  {
    label: "memory/embeddings stack",
    pattern: /^src\/memory\/(index|manager|embeddings|node-llama)\.ts$/,
  },
  { label: "agent command surface", pattern: /^src\/commands\/agent\.ts$/ },
  {
    label: "channel extensions",
    pattern:
      /^extensions\/(whatsapp|discord|slack|telegram|signal|matrix|irc|line|msteams|email)\//,
  },
];

/**
 * Total bundled module ceiling. Was 8,618 with the boundary violations in place and is
 * 3,613 without them; the remaining weight is third-party SDKs (pi-ai -> @mistralai,
 * @aws-sdk/client-bedrock), not boundary violations. Raise this only with a measurement
 * showing the added modules are genuinely needed.
 */
const MODULE_BUDGET = 4200;

type Graph = { inputs: string[]; chainTo: (target: string) => string };

async function buildGraph(entry: string = ENTRY): Promise<Graph> {
  const result = await build({
    entryPoints: [resolve(REPO_ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    metafile: true,
    // outdir names the copy-loader outputs; write:false means nothing reaches disk.
    write: false,
    outdir: resolve(REPO_ROOT, "node_modules/.cache/plugin-graph-budget"),
    logLevel: "silent",
    absWorkingDir: REPO_ROOT,
    loader: { ".node": "copy" },
    // Optional platform-specific packages that need not resolve for this measurement.
    external: ["@node-llama-cpp/*", "chromium-bidi/*"],
  });

  const inputs = result.metafile.inputs;
  const entryKey =
    Object.keys(inputs).find((name) => name === entry) ??
    Object.keys(inputs).find((name) => name.endsWith(entry));
  if (!entryKey) {
    throw new Error(`entry ${entry} missing from metafile`);
  }

  const edges = new Map<string, string[]>();
  for (const [name, info] of Object.entries(inputs)) {
    edges.set(
      name,
      info.imports.map((entry) => entry.path).filter((path) => inputs[path]),
    );
  }

  const parent = new Map<string, string | null>([[entryKey, null]]);
  const queue = [entryKey];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    for (const next of edges.get(current) ?? []) {
      if (parent.has(next)) {
        continue;
      }
      parent.set(next, current);
      queue.push(next);
    }
  }

  return {
    inputs: [...parent.keys()],
    chainTo: (target: string) => {
      const chain: string[] = [];
      let cursor: string | null | undefined = target;
      while (cursor) {
        chain.push(cursor);
        cursor = parent.get(cursor) ?? null;
      }
      return chain.reverse().join("\n  -> ");
    },
  };
}

describe("provider plugin import graph budget", () => {
  let graph: Graph;

  beforeAll(async () => {
    graph = await buildGraph();
  }, 120_000);

  it("finds the entry's graph", () => {
    expect(graph.inputs.length).toBeGreaterThan(100);
  });

  for (const rule of FORBIDDEN) {
    it(`does not reach the ${rule.label}`, () => {
      const hit = graph.inputs.find((name) => rule.pattern.test(name));
      expect(
        hit ? `${ENTRY} reaches the ${rule.label}:\n  ${graph.chainTo(hit)}` : null,
      ).toBeNull();
    });
  }

  it("stays within the module budget", () => {
    expect(
      graph.inputs.length,
      `${ENTRY} pulls ${graph.inputs.length} modules (budget ${MODULE_BUDGET})`,
    ).toBeLessThanOrEqual(MODULE_BUDGET);
  });
});

/**
 * The same guard, pointed at the migration seams.
 *
 * The entry above measures ONE provider plugin, which is why six `easy-*` seams could be
 * added during chunk 01 with this file green throughout: no `src/plugin-sdk/*` entrypoint
 * was ever an entry of it, so a seam reaching a channel extension was invisible. These
 * entries close that. A seam is exactly the shape that goes wrong -- it is imported by
 * plugin code that runs in the gateway process and, in the plugin test lane, by suites
 * whose aliases cover only a handful of subpaths, so an accidental edge into an extension
 * surfaces there as "cannot find package easy/plugin-sdk/<something>" in a file the
 * suite has never heard of.
 *
 * Ceilings are the measured size of each graph at the time of writing, with no slack, per
 * the convention on the budget above: raise one only with a measurement showing the added
 * modules are genuinely needed.
 */
const SEAM_BUDGETS: Array<{ subpath: string; modules: number; reachesChannelExtension?: string }> =
  [
    // +1 on EVERY seam, measured 2026-08-28 by R1 stage 1: `canon/env-names.ts`, the
    // one owner of the Easy/OpenClaw environment-name pairs. It is a leaf (no imports
    // of its own) and it is reached from `infra/home-dir.ts`, which every graph here
    // already pulls, so the cost is exactly one module and it lands everywhere. The
    // alternatives were worse: restating the EASY_HOME pair inside home-dir.ts splits
    // the owner, and putting it in config-path.ts makes a cycle (config-path already
    // imports home-dir).
    { subpath: "easy-orchestration", modules: 3 },
    // Chunk 04's job sandbox builders: the exec-wrapper uid decision and the
    // worker's sandbox prompt block. Two modules -- itself and
    // `orchestration/sandbox-constraints.ts` -- because its only other import
    // is the orchestration type vocabulary, which is erased.
    { subpath: "easy-job-sandbox", modules: 2 },
    // Chunk 05's tool hub: the catalog, toolsets, tool input schemas, the
    // per-agent tool-config store and the result builders. 18 = the six moved
    // modules, the three policy data files the toolsets and the store read,
    // the canon (config-path, paths, env-names) plus infra/home-dir, the orchestration type
    // vocabulary, the system-agent ids, the plugin-state basename and the
    // global-singleton helper. Measured 2026-08-29 with the metafile method
    // above; reaches no channel extension. 21 since chunk 07 stage two: the
    // catalogue's boot probe teaches the one owner-only name source
    // (`agents/tools/policy/owner-only.ts`), which reads the name normaliser
    // (`tool-policy-shared.ts` and the core `tool-catalog.ts` it imports).
    { subpath: "easy-tool-registry", modules: 21 },
    // Chunk 07 stage two's tool-visibility runtime: the per-agent allowlist
    // reader, the not-found classifier, the in-run failure-loop tracker, the
    // session's loaded-tools accessors and the tools_load factory.
    // 3,550 = the config graph (3,487, the same weight easy-config carries:
    // the reader composes the per-agent files into the config it reads, and
    // `config/agent-files.ts` alone is 3,483 of it) plus the session store the
    // loaded-tools accessors write (the easy-sessions weight, which this graph
    // mostly already carried) and the seven policy modules. The weight is
    // inherent to reading the agent roster and the session entry, not to the
    // move: the plugin's own reader and accessors reached both through
    // `easy/plugin-sdk/easy-config` and `easy/plugin-sdk/config-runtime`.
    // Measured 2026-08-29 with the metafile method above; reaches no channel
    // extension.
    { subpath: "easy-tool-visibility", modules: 3550 },
    // Chunk 06's dynamic tools, whole: the schema, storage, the catalogue, the
    // vault-backed secret slots, the executor, the registrar, reprovisioning
    // and the ten authoring tools. 3,512, and the weight was there before the
    // move: `secret-store.ts` is 3,484 on its own because the vault runtime
    // reaches the auth-profile and provider-catalog graph, and the plugin's own
    // secret store already reached it through `easy/plugin-sdk/vault`, a
    // subpath this table never measured. The four modules that arrived in
    // series 3 cost 18 between them (alias-targets is 8 on its own; the
    // executor, registrar and tool-create add the orchestration store, the
    // sandbox reachability predicate and the policy groups, all of which the
    // vault graph mostly already carried). The row sits alongside easy-agents
    // (3,493) and easy-config (3,487) for the same reason. It reaches no
    // channel extension, which is the line that matters. Measured 2026-08-29
    // with the metafile method above.
    { subpath: "easy-dynamic-tools", modules: 3512 },
    { subpath: "easy-routing", modules: 4 },
    // The domain event bus, its publishers, its store and the maintenance
    // pass. 31 = the store seam's 26 plus the four event modules and the
    // maintenance pass; the publishers reach `agents/policy/system-agents.ts`
    // for the passthrough id, which the store seam already pulls.
    { subpath: "easy-domain-events", modules: 31 },
    // Chunk 09's sessions domain: the session index over easy.db, the typed
    // chat Trash, the context usage, the project-change and title helpers,
    // the passthrough reaper, the hooks installer and the recovery tools.
    // 3,980 = the sessions graph (the hooks reach surface-presence and the
    // project-change helper reaches the system-entry writer, both cut down by
    // R4) plus the loopback client the recovery tools drive the gateway
    // through. Measured 2026-08-29 with the metafile method above; reaches no
    // channel extension.
    { subpath: "easy-session-index", modules: 3980 },
    // Chunk 04's project-scope surface: the ownership-guarded entity-link path,
    // the Workspace / Memory-Space classification and the agent tags. 129 = the
    // orchestration-store seam's 26 plus the easy.db project store and its
    // leaves. Cheap because it reaches the project store and nothing that reads
    // config.
    { subpath: "easy-projects-scope", modules: 129 },
    // Chunk 08's Workspace layer: the path guard and every read and mutation on
    // a Workspace on disk, the browser-cache contract for a Workspace file URL,
    // and since series 08c/08d the sync baseline record, the mount and scheduler
    // policy, the instance-wide transfer queue and the Google Workspace Drive
    // bridge; since 08e the directory-download archive, the large-upload
    // tracker, the mount-shadow refusal and the `workspace.list` filter; since
    // 08g the shared project-resource policy (`projects/resource-access.ts`),
    // which has no imports at all and is the single module of the 38 -> 39;
    // since 08h the rclone driver itself (`workspaces/sync.ts`).
    // 39 -> 144 is that driver, and 105 of the 105 are the JOBS STORE it reads
    // `getJob` from plus the orchestration store under it. Not new weight for
    // the plugin: it reached the same two graphs through
    // `easy/plugin-sdk/easy-jobs` (that row measures 135) and
    // `easy-orchestration-db` (26) before the driver moved, and the driver
    // itself is fetch and child-process work with no library behind it.
    // 38 = the file layer's 7 (the two file modules, the canon paths,
    // config-path and env-names, infra/home-dir, and the seam), the three
    // modules that arrived, the orchestration store's graph behind the baseline
    // record (21 of the 26 the easy-orchestration-db row measures: the rest are
    // its own seam module and the canon and home-dir modules this seam already
    // carried), and the truncation helper the sync-error classifier formats
    // with. The store is where the jump comes from and it is not new weight for
    // the plugin: `sync-baselines.ts` read the same store through
    // `easy/plugin-sdk/easy-orchestration-db` before it moved. The mount policy
    // stays arithmetic with no I/O, and the queue adds only the global-singleton
    // helper, which the store graph already carries. The Drive bridge is the
    // last two: it takes its credentials from a runtime the gateway registers
    // at RPC time rather than from a client library, so it reaches nothing else.
    // 08e's four leaves are 4 for 4: the zip writer is hand-rolled over node
    // builtins with no library behind it, the tracker holds its map on the
    // global-singleton helper already counted here, the mount-shadow refusal has
    // no imports at all, and the list filter binds only an orchestration TYPE,
    // which erases.
    // Measured 2026-08-29 with the metafile method above; reaches no channel
    // extension.
    // 3,619 -> 3,621 is 08l's access decider: two modules, because everything
    // it reads -- the projects store, the Memory Space registry, the agent
    // tags -- this seam already carried.
    { subpath: "easy-workspaces", modules: 3621 },
    { subpath: "easy-paths", modules: 5 },
    { subpath: "easy-infra", modules: 7 },
    { subpath: "easy-platform", modules: 7 },
    // The orchestration store, its migrator and their leaf dependencies; reaches no
    // channel extension. Measured 2026-08-29 with the metafile method above.
    { subpath: "easy-orchestration-db", modules: 26 },
    { subpath: "easy-gateway", modules: 380 },
    // 3,486 is most of the anthropic entry's own 4,200 ceiling. Both of these reach it
    // through the config graph, which pulls the plugin runtime; neither reaches a channel
    // extension, which is the line that matters, but neither is cheap either.
    // 3,487 -> 3,493, measured 2026-08-29 by chunk 04 with the metafile diff: the
    // five agent predicates it moved (sandbox flag, ownership, skill role,
    // profiles and their built-in data) plus `config/mutate.ts`, whose own
    // dependencies this graph already carried. Still no channel extension.
    { subpath: "easy-agents", modules: 3493 },
    { subpath: "easy-config", modules: 3487 },
    // Both +3 on 2026-08-29 (chunk 09): agents/session-project-workspace.ts, which
    // every agent-tool graph carries through exec, resolves the session's project
    // workspace itself now instead of through a plugin-filled bridge, so it reaches
    // chat-catalog/session-index.ts, trash/chat-trash.ts and trash/report-prune.ts.
    // Measured with the metafile diff; still no channel extension.
    // Both measured 2026-08-29 after side chunk R4 cut the two edges behind the former
    // "known exception" rows. easy-sessions was 8,685, the 2026-08-13 incident's own
    // size: sessions/surface-presence took the system-entry writer, the writer took
    // loadSessionEntry from the session-utils hub, and the hub's listing side imports
    // the subagent registry, which reaches the agent runner and, through the tools,
    // the outbound stack and the plugin runtime, every channel extension (333 modules
    // over 91 crossing edges from 22 core files, 21 of them behind that one import).
    // The lookup cluster is its own leaf now (gateway/session-utils.lookup.ts). The
    // remaining crossing on both rows was config/sessions importing the discord
    // extension for one pure string function, now core's own
    // (config/sessions/explicit-session-key-normalization.discord.ts). The
    // `reachesChannelExtension` branch below stays for the next honest exception.
    { subpath: "easy-session-files", modules: 3540 },
    { subpath: "easy-sessions", modules: 3550 },
    // The precedence chain, the visibility resolver and the sync engine: the
    // projects store and its skills library (the resolver probes the active
    // project first), the gateway skill catalog behind the workspace leg, the
    // agent role and sandbox-flag caches, the session index behind the
    // per-session loaded-skill list, the config mutator the sync writes
    // `skills.entries` through, and the canon path resolver under all of it.
    // 3,585 for resolution alone, 3,637 once visibility brought the session
    // store, 3,641 with sync (the stemmer and the config mutator, both already
    // reached by another route), 3,644 with the output formatters and the two
    // tool factories, 3,645 with the skills RPC handlers and 3,647 with
    // skills_load -- the handlers and the loader reach the same project store
    // and skills modules the seam already carried, so the whole RPC surface
    // cost one module and the loader two (the tool-policy allow-list reader).
    // Reaches no channel extension.
    { subpath: "easy-skills", modules: 3647 },
    // Chunk 15's jobs store: the writer of record for jobs, runs, tasks,
    // messages, activities and task_sessions in jobs/orchestration.db, read and
    // written by the ~40 job/task/run/teammate tools, the orchestrator, the job
    // RPCs and the workspace watcher.
    // 136 = the nine store modules (the worker ledger joined them in series 2,
    // and is the whole of the +1: it reaches the store, the publishers and the
    // types, all of which were already here), the orchestration store and its migrator
    // (the easy-orchestration-db row's 26), the domain-event publishers and bus
    // (the easy-domain-events row's 31, which shares the store's leaves), and
    // the projects store the two delete paths and the project-scoped listings
    // read -- which is where nearly all of it comes from: the easy-projects-scope
    // row measures that same graph at 129. It is not new weight for the plugin.
    // `registry.ts` imported `easy/plugin-sdk/projects`, `easy-domain-events`
    // and `easy-orchestration-db` before it moved, so every one of these modules
    // was already in the graph of every plugin file that touched a job.
    // Measured 2026-08-29 with the metafile method above; reaches no channel
    // extension.
    { subpath: "easy-jobs", modules: 136 },
    // Chunk 08's Fold layer: the HTTP client for a Fold instance, the endpoint
    // credential resolver with its one-shot vault migration, the per-source
    // credential grants, and the input contracts of the Fold sources surface.
    // 3,489 is almost entirely the VAULT: `getVaultService` reaches the vault
    // runtime, which reaches the config graph, which is the ~3,480 floor every
    // seam in this neighbourhood pays (easy-config 3,487, easy-agents 3,493).
    // It is not new weight for the plugin -- eight plugin files already reach
    // the same graph through `easy/plugin-sdk/vault`, which measures 8,711 on
    // its own. Making the config write lazy again was tried and measured: it
    // changes nothing, because the vault runtime carries the config graph
    // whatever this module does. The client itself is a fetch wrapper over the
    // gate helper and costs a handful. 3,490 -> 3,613 is 08k's Fold manager,
    // which reads the Memory Space registry and the context-source store: the
    // same projects graph every seam in this neighbourhood already carries. 08g's shared re-index guard is the
    // single module of the 3,489 -> 3,490: it takes a client by parameter and
    // imports nothing but types. Measured by scripts/add-seam.mjs with the
    // metafile method above; reaches no channel extension.
    { subpath: "easy-fold", modules: 3613 },
    // Chunk 15's job core (`src/jobs/model/`): the Project boundary a job's agent selection is
    // scoped by, the resume-limit and dirty-completion predicates, the living
    // plan's outstanding stages, and the coordination context every coordinator
    // and worker reads on waking.
    // Its own row rather than a widening of `easy-jobs`, and the reason is the
    // size of it: the STORE's graph is 136 modules, while this one reaches the
    // session store (transcript resolution), the sandbox constraint builder,
    // the Workspace file layer and the agent registry the coordinator's
    // Available Agents block is built from. It lands at 3,640 -- the same order
    // as `easy-skills` (3,585) and `easy-session-index` (3,980), all of which
    // reach the config graph and the plugin runtime through it. Folding the two
    // together would have hidden the store's 136 inside this number and tied
    // the store seam's retirement to this one's.
    // The prompt builders are the last +4 (3,636 -> 3,640): the agent registry's
    // profiles and the package-root resolver the template assets are read
    // through. Everything else they touch was already here.
    // Measured 2026-08-29 with the metafile method above; reaches no channel
    // extension.
    { subpath: "easy-jobs-core", modules: 3640 },
    // Chunk 08's knowledge layer: the core agents' primary Memory Space
    // identities, the effective context-source resolver and, since 08i, the
    // Memory Space registry with its scaffold.
    // The first two are pure policy over values the caller already holds and
    // measured 3 with the seam. 3 -> 135 is the registry: it is a DB-backed
    // store, so it brings the orchestration store and its migrator (the
    // easy-orchestration-db row's 26), the projects store behind the two delete
    // paths and the workspace-ownership read (the easy-projects-scope row
    // measures that graph at 129, and it is nearly all of this), the context
    // sources store behind the Fold-binding read, and the memory-spaces
    // provider. Not new weight for the plugin: `memory-systems.ts` imported
    // `easy/plugin-sdk/easy-orchestration-db`, `projects`,
    // `easy-projects-scope` and `context-sources` before it moved, so every one
    // of these modules was already in the graph of every plugin file that
    // touched a Memory Space.
    // 135 -> 3,590 is 08j's access resolver, and all of it is ONE import:
    // `isAgentSandboxed`, which reaches the sandboxed-agent cache and through it
    // the config graph -- the same ~3,480 floor easy-config (3,487) and
    // easy-agents (3,493) pay. Also not new weight: the resolver imported
    // `easy/plugin-sdk/easy-agents` for that exact function before it moved.
    // The resolver looks the jail state up ITSELF when the caller omits it,
    // which is deliberate and is why the import cannot simply be dropped: no
    // call site can forget to pass it, and forgetting is how the 2026-07
    // tool-advertisement bug happened.
    // Measured by scripts/add-seam.mjs with the metafile method above; reaches
    // no channel extension.
    { subpath: "easy-knowledge", modules: 3590 },
    // Chunk 08's context-source SERVICE (distinct from the older
    // `context-sources` subpath, which is the store beneath it): the dynamic
    // Fold source registry, the per-project connections, the resource-derived
    // bindings and the per-source client cache. 3,613 is the store plus the
    // projects graph plus the Fold client, all of which the plugin already
    // reached through `easy/plugin-sdk/context-sources`, `projects` and this
    // chunk's own `easy-fold`. Measured by scripts/add-seam.mjs with the
    // metafile method above; reaches no channel extension.
    { subpath: "easy-context-sources", modules: 3613 },
    // Per-agent prompt configuration (agents/prompt-config/config.ts): the
    // skills and tools tier resolvers, the role defaults, the shipped default
    // configs, prompt-config.json and its 5s read cache. Six modules because
    // the resolver reads two data surfaces it does not own -- the dynamic-tool
    // catalogue (for a sandboxed agent's own `sandbox_` tools) and the jail
    // floor -- and each pulls its own small graph. No IO beyond the workspace
    // file the caller names, no store, no channel extension.
    { subpath: "easy-prompt-config", modules: 6 },
    // Conversation TODOs (`sessions/todos.ts`) plus the session store it reads
    // and writes: `config/sessions.js` and everything the store pulls in to
    // resolve a path and hold a row. Nothing in the todos module itself is
    // heavy -- the graph is the session store's, the same one `easy-sessions`
    // (3,547) and `easy-session-files` (3,540) already carry. No channel
    // extension. One consumer: `plugin/src/tools/todo.ts` (chunk 22).
    { subpath: "easy-todos", modules: 3540 },
    // The live voice call registry, the speak-back mode and the Vault-backed
    // provider credentials (`src/voice/`). Three modules; the count is what
    // they reach through the transcript writer (`gateway/system-entry.ts`),
    // the session store (`config/sessions.ts`), surface presence and the Vault
    // runtime, which between them pull in the config, sessions and
    // agent-runtime layers. Credentials added exactly ONE module the registry
    // had not already reached (3552 -> 3553): the Vault graph was already
    // there through the system-entry writer. Reaches no channel extension.
    { subpath: "easy-voice", modules: 3553 },
    // The single authority on where an existing agent's workspace is
    // (agents/registry/agent-workspace.ts): runtime workspace, then a supplied
    // composed config, then a fresh disk config composed with the per-agent
    // registration files, then the gateway's canonical fallback.
    // Nearly all of the 3,486 is ONE import and it is unavoidable: composing
    // the registration files means reading config, which is the same ~3,480
    // floor easy-config (3,487) and easy-agents (3,493) pay. Not new weight for
    // the plugin -- every consumer of this resolver already imported
    // `easy/plugin-sdk/easy-config` for `composeAgentsIntoConfig` before the
    // move. Reaches no channel extension.
    { subpath: "easy-agent-workspace", modules: 3486 },
    // The role resolvers (agents/prompt-config/roles.ts) and the LLM-input
    // capture store (agents/prompt-config/capture.ts): the bounded hot cache,
    // its two disk paths and the tool summariser.
    // 3,495 is the workspace authority's 3,486 -- the capture files live under
    // the agent's workspace, so it resolves through the same authority -- plus
    // the profile registry the role resolvers join against and the prompt-config
    // module they infer with. Reaches no channel extension.
    { subpath: "easy-prompt-capture", modules: 3495 },
    // The readiness marker and the model-catalog warm-up
    // (`platform/gateway-warmup.ts`), its dist-directory probe, and the boot
    // profiler it records a span with. Five modules and no store: the catalogue
    // itself is loaded by a CommonJS require of a built chunk at runtime, so the
    // thing being warmed is deliberately NOT in this graph. No channel
    // extension. Two consumers: `plugin/src/boot/init.ts` (chunk 23) and
    // `plugin/src/rpc/status.ts` (chunk 14).
    { subpath: "easy-gateway-warmup", modules: 5 },
    // Chunk 08's agent template gallery: the bundled and user loaders, the
    // summary and lite projections, the pack reader. 82 = the registry, the
    // `yaml` parser it reads `template.yaml` with, the truncation helper it
    // builds search text with, the canon's config-home and bundled-gallery
    // resolvers, and their leaves. No store and no client: the gallery is files
    // on disk, which is why this is two orders of magnitude below its
    // neighbours. Measured by scripts/add-seam.mjs with the metafile method
    // above; reaches no channel extension.
    { subpath: "easy-templates", modules: 82 },
  ];

describe("migration seam import graph budget", () => {
  const graphs = new Map<string, Graph>();

  beforeAll(async () => {
    for (const seam of SEAM_BUDGETS) {
      graphs.set(seam.subpath, await buildGraph(`src/plugin-sdk/${seam.subpath}.ts`));
    }
  }, 300_000);

  for (const seam of SEAM_BUDGETS) {
    const channelRule = FORBIDDEN.find((rule) => rule.label === "channel extensions")!;

    if (seam.reachesChannelExtension) {
      it(`records ${seam.subpath} as the known channel-extension exception`, () => {
        const graph = graphs.get(seam.subpath)!;
        const hit = graph.inputs.find((name) => channelRule.pattern.test(name));
        // Asserted as PRESENT on purpose: when the underlying edge is fixed this fails,
        // which is the prompt to delete the exception rather than let it rot.
        expect(
          hit,
          `${seam.subpath} no longer reaches a channel extension -- delete this exception`,
        ).toBeTruthy();
      });
      continue;
    }

    it(`${seam.subpath} does not reach a channel extension`, () => {
      const graph = graphs.get(seam.subpath)!;
      const hit = graph.inputs.find((name) => channelRule.pattern.test(name));
      expect(
        hit
          ? `src/plugin-sdk/${seam.subpath}.ts reaches a channel extension:\n  ${graph.chainTo(hit)}`
          : null,
      ).toBeNull();
    });
  }

  for (const seam of SEAM_BUDGETS) {
    it(`${seam.subpath} stays within its module budget`, () => {
      const graph = graphs.get(seam.subpath)!;
      expect(
        graph.inputs.length,
        `src/plugin-sdk/${seam.subpath}.ts pulls ${graph.inputs.length} modules (budget ${seam.modules})`,
      ).toBeLessThanOrEqual(seam.modules);
    });
  }
});
