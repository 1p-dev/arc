import { configDefaults, defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  test: {
    // Never collect out of a sibling worktree. `.local/worktrees/*` are live
    // checkouts of OTHER branches -- 567 test files at the time of writing --
    // and vitest's default excludes do not cover them. Run this config from the
    // repo root and one filter collects the same file from every worktree, so a
    // run reports another branch's results as yours with nothing in the output
    // saying so. Today the cwd-relative `setupFiles` below happens to abort such
    // a run first; that is an accident, not a guard, and fixing it would unmask
    // this silently.
    exclude: [
      ...configDefaults.exclude,
      "**/.local/worktrees/**",
      // Quarantined 2026-08-19: the smoke and e2e layers were retired as
      // old and broken (operator call). Kept in-tree rather than deleted so
      // the passing cases can be salvaged, but excluded so a bare
      // `vitest run` does not collect them.
      "**/legacy/**",
    ],
    // Load .env.test for connection config
    env: {},
    setupFiles: ["./setup.ts"],
    // Generous timeouts -- we're talking to a real gateway
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Sequential -- tests share a single SQLite database via the gateway.
    // Parallel execution causes "database is locked" errors and connection
    // exhaustion (WebSocket hookTimeout failures).
    pool: "forks",
    // Sequential, but NOT pinned into one long-lived fork. singleFork ran all
    // 423 files in a single child, whose RSS climbed monotonically (306MB ->
    // 3.3GB measured, GC sawtooth on a rising floor) until the child died and
    // the parent reported ERR_IPC_CHANNEL_CLOSED -- taking every file it had
    // not reached with it (#596). fileParallelism keeps the one-file-at-a-time
    // ordering the shared SQLite gateway needs, while letting the pool recycle
    // the worker so memory is released between files.
    fileParallelism: false,
    // Alias the gateway's plugin SDK and its selected sub-packages so unit
    // tests can import plugin code without a published npm dependency. The
    // actual JS lives in ../easyclaw/dist/plugin-sdk/ (the package is named
    // `easy`; the directory is easyclaw). Every pattern accepts both package
    // names -- `easy`, and `openclaw` for one release after the rename (R1
    // step 4) -- and maps them to ONE file, so the two spellings are one
    // module here as they are in the image. Tests that want to stub these out
    // further (e.g. the v4 targetResolver tests) overlay this with
    // vi.mock("easy/...").
    alias: [
      {
        // The plugin's stores import DEFAULT_PROJECT_ID from here, so without the
        // alias every suite that touches the plugin DB dies at import with
        // "Cannot find package 'easy/plugin-sdk/projects'". Source rather
        // than dist: this is a constants surface, and pointing at src keeps it
        // honest when the SDK moves.
        find: /^(?:easy|openclaw)\/plugin-sdk\/projects$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/projects.ts"),
      },
      {
        // A constants surface (the canon fault-injection flag key imported by
        // the dev-fake catalog); src keeps it honest when the SDK moves.
        find: /^(?:easy|openclaw)\/plugin-sdk\/test-model$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/test-model.ts"),
      },
      {
        // The update gate, now gateway-owned; the plugin's boot check, prompt
        // directive, update.* RPCs and site_admin actions reach it through this
        // seam. Source rather than dist so the gate's tests run against the
        // implementation the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/update-gate$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/update-gate.ts"),
      },
      {
        // The tool policy resolver and its data (group definitions, hard
        // exclusions, the visibility decision), gateway-owned since chunk 07
        // stage one; the plugin's tools-visibility.ts and the group-file shims
        // defer to it. Source rather than dist so the order and floor pins run
        // against the implementation the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/tool-policy$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/tool-policy.ts"),
      },
      {
        // Migration seam for the cross-cutting infrastructure the plugin used
        // to own (the request gate first). Source rather than dist so any
        // plugin-side suite that still reaches it runs against the code the
        // gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-infra$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-infra.ts"),
      },
      {
        // Migration seam for the agent-domain primitives the plugin used to own
        // (the system-agent policy first). Source rather than dist, same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-agents$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-agents.ts"),
      },
      {
        // Migration seam for the tool hub the plugin used to own (the tool
        // catalogue, toolsets, tool input schemas, the per-agent tool-config
        // store, the result builders). Source rather than dist so the chunk-05
        // pins run against the implementation the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-tool-registry$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-tool-registry.ts"),
      },
      {
        // Migration seam for the tool-visibility runtime the plugin used to own
        // (the per-agent allowlist reader and its mtime cache, the not-found
        // classifier and remedy, the in-run failure-loop tracker). Source
        // rather than dist: the reader's cache and the tracker's streak map are
        // process singletons, so a suite must reach the same ones the code
        // under test fills.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-tool-visibility$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-tool-visibility.ts"),
      },
      {
        // Migration seam for the Workspace file layer the plugin used to own:
        // the path guard and every read and mutation on a Workspace on disk.
        // Source rather than dist, same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-workspaces$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-workspaces.ts"),
      },
      {
        // Migration seam for the session-key classifiers the plugin used to
        // own. Source rather than dist, same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-routing$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-routing.ts"),
      },
      {
        // Migration seam for the session-scoped state the plugin used to own
        // (surface presence first). Source rather than dist, same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-sessions$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-sessions.ts"),
      },
      {
        // Migration seam for the loopback gateway client the plugin used to
        // own. Source rather than dist, same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-gateway$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-gateway.ts"),
      },
      {
        // Migration seam for the orchestration type vocabulary the plugin used
        // to own. Source rather than dist, same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-orchestration$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-orchestration.ts"),
      },
      {
        // Migration seam for the job sandbox builders (the exec wrapper's uid
        // decision and the worker's sandbox prompt block). Source rather than
        // dist so the byte-for-byte prompt pin runs against the real text.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-job-sandbox$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-job-sandbox.ts"),
      },
      {
        // Migration seam for the platform layout fact (canon/paths.ts): every
        // state, config, workspace, skills and Fold path the plugin resolves.
        // Source rather than dist, same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-paths$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-paths.ts"),
      },
      {
        // Migration seam for the live-config mutation helpers (mutateConfigFile
        // over the gateway's one write transaction). Source rather than dist,
        // same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-config$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-config.ts"),
      },
      {
        // Migration seam for the platform facts (the build identity first).
        // Source rather than dist, same reason.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-platform$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-platform.ts"),
      },
      {
        // Migration seam for the on-disk session locators and transcript
        // readers. Its own subpath so the suites that double it with bare
        // factories keep their blast radius. Source rather than dist.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-session-files$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-session-files.ts"),
      },
      {
        // Migration seam for the orchestration store: the gateway's one
        // connection to jobs/orchestration.db, its version gate and its
        // migrator. Source rather than dist so every plugin-lane suite that
        // opens the store runs against the code the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-orchestration-db$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-orchestration-db.ts"),
      },
      {
        // Migration seam for the domain event bus, its publishers, its SQLite
        // store and the throttled maintenance pass. Source rather than dist:
        // the suites that double it need the real module behind
        // `importOriginal`, and a bus is a singleton, so a suite must reach
        // the same one the code under test publishes to.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-domain-events$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-domain-events.ts"),
      },
      {
        // Migration seam for the sessions domain: the session index, the
        // context usage, the project-change and title helpers, the reaper,
        // the hooks installer and the recovery tool factories. Source rather
        // than dist: the compaction-policy map, the tool cache and the
        // reaper's start guard are process singletons, so a suite must reach
        // the same ones the code under test fills.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-session-index$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-session-index.ts"),
      },
      {
        // Migration seam for the dynamic-tool foundations: the definition
        // schema, storage, the in-memory catalogue and the vault-backed secret
        // slots. Source rather than dist: the catalogue is a singleton, so a
        // suite must reach the same one the code under test fills.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-dynamic-tools$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-dynamic-tools.ts"),
      },
      {
        // Migration seam for the project-scope surface: the ownership-guarded
        // entity-link path, the Workspace / Memory-Space classification it
        // rests on, and the agent tags. Source rather than dist, like the rest
        // of the easy-* seams: the suites drive it against a temp store.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-projects-scope$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-projects-scope.ts"),
      },
      {
        // The provider arm of operator intent (#488): pure canon derivation +
        // the alias-aware normaliser, consumed by onboard-auth's projection.
        find: /^(?:easy|openclaw)\/plugin-sdk\/provider-availability$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/provider-availability.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/conversation-runtime$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/conversation-runtime.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/agent-runtime$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/agent-runtime.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/curated-models$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/curated-models.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/config-runtime$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/config-runtime.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/resource-monitor$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/resource-monitor.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/provider-auth$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/provider-auth.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/provider-oauth-refresh$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/provider-oauth-refresh.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/provider-models$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/provider-models.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/gateway-runtime$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/gateway-runtime.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/infra-runtime$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/infra-runtime.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/vault$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/vault.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/plugin-entry$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/plugin-entry.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/context-sources$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/context-sources.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/projects$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/projects.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/chat-catalog$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/chat-catalog.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/routing$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/routing.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/session-transcript$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/session-transcript.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/engram$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/engram.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/memory-spaces$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/memory-spaces.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/temp-path$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/temp-path.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/state-paths$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/state-paths.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/tool-payload-bounds$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/tool-payload-bounds.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/tool-file-content$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/tool-file-content.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/gateway-restart$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/gateway-restart.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/acp-runtime$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/acp-runtime.ts"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/index.js"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-skills$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-skills.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-jobs$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-jobs.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-fold$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-fold.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-knowledge$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-knowledge.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-jobs-core$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-jobs-core.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-context-sources$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-context-sources.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-prompt-config$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-prompt-config.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-todos$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-todos.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-voice$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-voice.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-templates$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-templates.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-agent-workspace$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-agent-workspace.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-prompt-capture$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-prompt-capture.ts"),
      },
      {
        // Migration seam. Source rather than dist, like the rest of the easy-*
        // seams: the suites drive the module the gateway actually ships.
        find: /^(?:easy|openclaw)\/plugin-sdk\/easy-gateway-warmup$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/easy-gateway-warmup.ts"),
      },
      {
        // LAST RESORT, and it must stay last: every explicit entry above wins, including
        // the ones that deliberately point at dist. This catches the subpaths a suite
        // never imports but its GRAPH reaches -- a gateway module pulls the plugin
        // runtime, that pulls a channel extension, and the extension imports a dozen
        // subpaths nobody listed here. Before this, such a suite died at collection naming
        // a file it had never heard of (skills-load-notes-limit, on
        // extensions/signal/src/accounts.ts). Resolution only: it does NOT make the
        // core-to-extension edge legal, and the graph guard's "present" rows carry that
        // truth.
        find: /^(?:easy|openclaw)\/plugin-sdk\/(.+)$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/$1.ts"),
      },
      // `ws` is a transitive dep of plugin/src (subagentRuntimeFallback) that
      // tests/ does not itself depend on; point it at the gateway's copy so a
      // unit test can import plugin modules whose graph reaches it without a
      // socket ever being opened.
      { find: /^ws$/, replacement: resolve(__dirname, "../easyclaw/node_modules/ws/index.js") },
      // Vendored flowdown-runtime bare specifiers, so a backbone artifact (e.g. the
      // conductor) can be unit-tested with a mock rt without a vendored node_modules.
      {
        find: /^flowdown-runtime\/stepper$/,
        replacement: resolve(__dirname, "../flowdown/runtime/js/lib/stepper.mjs"),
      },
      {
        find: /^flowdown-runtime\/state$/,
        replacement: resolve(__dirname, "../flowdown/runtime/js/lib/state.mjs"),
      },
      {
        find: /^flowdown-runtime\/helpers$/,
        replacement: resolve(__dirname, "../flowdown/runtime/js/helpers.mjs"),
      },
      {
        find: /^flowdown-runtime$/,
        replacement: resolve(__dirname, "../flowdown/runtime/js/flowdown-runtime.mjs"),
      },
    ],
  },
});
