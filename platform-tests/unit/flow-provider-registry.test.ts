/**
 * Characterisation pins for the flow provider registry -- 866 lines and 21
 * exported functions with NO test naming any of them. The census control: the
 * same method finds 4, 2 and 18 suites for `setFlowTriggerState`, `listFlows`
 * and `createRun`; for this module it finds a type-only import and a path
 * string in a fixture list, and nothing else.
 *
 * Chunk 17, lane 17B, series 17B-e. Written green against
 * `runtime/src/flowdown/store/provider-registry.ts`, then repointed with it at
 * `runtime/src/flowdown/store/provider-registry.ts`.
 *
 * What this module decides, from FLOW-PROVIDER-RUNTIME-SPEC: a provider is
 * `draft` (dry-run, no dispatch), `active` (approved, events reach flows) or
 * `disabled` (nothing runs). Every automatic Flowdown run in the platform
 * begins with a row here saying `active`. The pins concentrate on the two
 * places that decide it -- the approval transition and the re-discovery
 * reconcile -- because both have a silent-failure direction: a provider that
 * quietly re-enables dispatches events nobody approved, and a re-discovery
 * that wipes an auto-disable reason leaves an operator with a disabled
 * provider and no explanation.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";

const workspaceList = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
vi.mock("../../runtime/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/workspaces/manager.js")>()),
  workspaceList,
}));

import {
  appendFlowProviderRunOutput,
  countFlowProviderEventsSince,
  createFlowProviderRun,
  deleteFlowProviderStateValue,
  disableFlowProvider,
  disableFlowProviders,
  discoverFlowProviders,
  finishFlowProviderRun,
  getFlowProvider,
  getFlowProviderRun,
  getFlowProviderState,
  listFlowProviderEvents,
  listFlowProviderRuns,
  listFlowProviders,
  listFlowProvidersByManagedBy,
  recordFlowProviderEvent,
  setFlowProviderRunPid,
  setFlowProviderState,
  setFlowProviderStateValue,
  updateFlowProviderEventDispatch,
  upsertChannelAdapterProvider,
  type FlowProvider,
} from "../../runtime/src/flowdown/store/provider-registry.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "flow-provider-registry-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  workspaceList.mockReset();
  workspaceList.mockResolvedValue([]);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** Insert a provider row directly, so state-machine cases need no filesystem. */
function seedProvider(overrides: Partial<FlowProvider> = {}): FlowProvider {
  const provider: FlowProvider = {
    id: overrides.id ?? "flow_provider_seed",
    workspaceId: overrides.workspaceId ?? "ws-1",
    name: overrides.name ?? "acme",
    description: overrides.description ?? "watches acme",
    path: overrides.path ?? "/tmp/acme/PROVIDER.md",
    kind: overrides.kind ?? "poller",
    state: overrides.state ?? "draft",
    manifestHash: overrides.manifestHash ?? "hash-1",
    manifest: overrides.manifest ?? { name: "acme" },
    artifact: overrides.artifact,
    createdAt: overrides.createdAt ?? "2026-08-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-08-01T00:00:00.000Z",
    approvedAt: overrides.approvedAt ?? null,
    approvedBy: overrides.approvedBy ?? null,
    lastError: overrides.lastError ?? null,
    managedBy: overrides.managedBy ?? "compiled-artifact",
  };
  getDb()
    .prepare(
      `INSERT INTO flow_providers (
      id, workspaceId, name, description, path, kind, state, manifestHash,
      manifestJson, artifactJson, createdAt, updatedAt, approvedAt, approvedBy,
      lastError, managedBy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      provider.id,
      provider.workspaceId,
      provider.name,
      provider.description,
      provider.path,
      provider.kind,
      provider.state,
      provider.manifestHash,
      JSON.stringify(provider.manifest),
      provider.artifact === undefined ? null : JSON.stringify(provider.artifact),
      provider.createdAt,
      provider.updatedAt,
      provider.approvedAt,
      provider.approvedBy,
      provider.lastError,
      provider.managedBy,
    );
  return provider;
}

describe("the approval transition", () => {
  it("stamps approval and clears the error when a provider goes active", () => {
    seedProvider({ lastError: "a poll failed" });
    const active = setFlowProviderState({ providerId: "flow_provider_seed", state: "active" });
    expect(active.state).toBe("active");
    expect(active.approvedAt).not.toBeNull();
    expect(active.approvedBy).toBe("operator");
    expect(active.lastError).toBeNull();
  });

  it("records who approved it when the caller says", () => {
    seedProvider();
    expect(
      setFlowProviderState({
        providerId: "flow_provider_seed",
        state: "active",
        approvedBy: "frank",
      }).approvedBy,
    ).toBe("frank");
  });

  /**
   * OBSERVED: leaving `active` does NOT clear the approval stamp. A provider
   * disabled after approval still reads as approved-by and approved-at, which
   * is the audit trail rather than the authority -- `state` is the authority.
   */
  it("keeps the approval stamp when the provider leaves active", () => {
    seedProvider();
    setFlowProviderState({
      providerId: "flow_provider_seed",
      state: "active",
      approvedBy: "frank",
    });
    const disabled = setFlowProviderState({ providerId: "flow_provider_seed", state: "disabled" });
    expect(disabled.state).toBe("disabled");
    expect(disabled.approvedBy).toBe("frank");
    expect(disabled.approvedAt).not.toBeNull();
  });

  it("lets an explicit lastError survive the activation clear", () => {
    seedProvider();
    expect(
      setFlowProviderState({
        providerId: "flow_provider_seed",
        state: "active",
        lastError: "approved with a warning",
      }).lastError,
    ).toBe("approved with a warning");
  });

  it("preserves the existing error when moving between non-active states", () => {
    seedProvider({ lastError: "rate limited" });
    expect(
      setFlowProviderState({ providerId: "flow_provider_seed", state: "draft" }).lastError,
    ).toBe("rate limited");
  });

  it("refuses a provider it cannot find, by name", () => {
    expect(() => setFlowProviderState({ providerId: "nope", state: "active" })).toThrow(
      "provider not found: nope",
    );
  });
});

describe("disabling a provider records why", () => {
  it("disables and keeps the reason", () => {
    seedProvider({ state: "active", approvedBy: "frank" });
    const disabled = disableFlowProvider({
      providerId: "flow_provider_seed",
      reason: "rate limit exceeded",
    });
    expect(disabled).toMatchObject({
      state: "disabled",
      lastError: "rate limit exceeded",
    });
  });

  /**
   * OBSERVED DEAD ARGUMENT. `disableFlowProvider` passes `approvedBy: null`,
   * plainly meaning to drop the approver -- but `setFlowProviderState` reads
   * `params.approvedBy` ONLY on the transition to `active`, and preserves the
   * stored value for every other state. So the argument has no effect and a
   * disabled provider keeps its approver.
   *
   * Harmless today, because `state` is the authority and nothing reads
   * `approvedBy` as permission. Pinned so that if the audit trail ever becomes
   * load-bearing, the gap is already written down rather than discovered.
   */
  it("does not actually drop the approver, though it asks to", () => {
    seedProvider({ state: "active", approvedBy: "frank" });
    const disabled = disableFlowProvider({
      providerId: "flow_provider_seed",
      reason: "rate limit exceeded",
    });
    expect(disabled.approvedBy).toBe("frank");
    // The control: the argument IS passed, so this is the setter ignoring it
    // rather than the caller forgetting to.
    expect(
      readFileSync(
        new URL(
          "../../runtime/src/flowdown/store/provider-registry.js",
          import.meta.url,
        ).pathname.replace(/\.js$/, ".ts"),
        "utf-8",
      ),
    ).toContain("approvedBy: null,");
  });

  it("counts only the providers it actually changed", () => {
    const a = seedProvider({ id: "p-a", name: "a", state: "active" });
    const b = seedProvider({ id: "p-b", name: "b", state: "disabled" });
    const c = seedProvider({ id: "p-c", name: "c", state: "draft" });
    expect(disableFlowProviders([a, b, c], "shutting down")).toBe(2);
    expect(getFlowProvider("p-b")!.lastError).toBeNull();
  });

  it("returns zero for an empty list", () => {
    expect(disableFlowProviders([], "nothing to do")).toBe(0);
  });
});

describe("listing providers", () => {
  it("filters by workspace and by state", () => {
    seedProvider({ id: "p-1", name: "one", workspaceId: "ws-1", state: "active" });
    seedProvider({ id: "p-2", name: "two", workspaceId: "ws-2", state: "active" });
    seedProvider({ id: "p-3", name: "three", workspaceId: "ws-1", state: "draft" });
    expect(
      listFlowProviders({ workspaceId: "ws-1" })
        .map((p) => p.id)
        .toSorted(),
    ).toEqual(["p-1", "p-3"]);
    expect(listFlowProviders({ workspaceId: "ws-1", state: "active" }).map((p) => p.id)).toEqual([
      "p-1",
    ]);
    expect(listFlowProviders().length).toBe(3);
  });

  /**
   * Channel-adapter rows carry the sentinel workspaceId `*` because an adapter
   * is not workspace-scoped. They must appear in EVERY workspace's list, or a
   * flow in one workspace cannot see the channel it is triggered by.
   */
  it("surfaces the workspace-agnostic sentinel rows in every workspace", () => {
    seedProvider({ id: "p-ws", name: "scoped", workspaceId: "ws-1" });
    seedProvider({
      id: "p-any",
      name: "adapter",
      workspaceId: "*",
      managedBy: "channel-adapter",
    });
    expect(
      listFlowProviders({ workspaceId: "ws-1" })
        .map((p) => p.id)
        .toSorted(),
    ).toEqual(["p-any", "p-ws"]);
    expect(listFlowProviders({ workspaceId: "ws-9" }).map((p) => p.id)).toEqual(["p-any"]);
  });

  it("partitions by who owns the row", () => {
    seedProvider({ id: "p-art", name: "artifact", managedBy: "compiled-artifact" });
    seedProvider({ id: "p-chan", name: "channel", managedBy: "channel-adapter" });
    expect(listFlowProvidersByManagedBy("channel-adapter").map((p) => p.id)).toEqual(["p-chan"]);
    expect(listFlowProvidersByManagedBy("compiled-artifact").map((p) => p.id)).toEqual(["p-art"]);
  });
});

/** Write a PROVIDER.md so discovery has something to read. */
function seedManifest(workspaceRoot: string, name: string, frontMatter: string): void {
  const dir = join(workspaceRoot, "trigger-providers", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "PROVIDER.md"), `---\n${frontMatter}\n---\n\nProse.\n`, "utf8");
}

describe("re-discovery reconciles without overwriting the operator", () => {
  let workspaceRoot: string;

  beforeEach(() => {
    workspaceRoot = join(directory, "ws");
    mkdirSync(workspaceRoot, { recursive: true });
    workspaceList.mockResolvedValue([{ id: "ws-1", localPath: workspaceRoot }]);
  });

  it("discovers a provider from its manifest and defaults it to draft", async () => {
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller");
    const [provider] = await discoverFlowProviders();
    expect(provider).toMatchObject({
      workspaceId: "ws-1",
      name: "acme",
      kind: "poller",
      state: "draft",
      managedBy: "compiled-artifact",
    });
  });

  /**
   * THE INVARIANT THAT MATTERS. Discovery runs on every reconcile. If it took
   * the manifest's state, an operator's approval -- or an auto-disable -- would
   * be undone by the next sweep, and an unapproved provider would start
   * dispatching events.
   */
  it("keeps the stored state, not the manifest's, on re-discovery", async () => {
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller\nstate: active");
    const [first] = await discoverFlowProviders();
    disableFlowProvider({ providerId: first.id, reason: "rate limit exceeded" });
    const [again] = await discoverFlowProviders();
    expect(again.state).toBe("disabled");
  });

  /**
   * Paired with the above: when a preserved state is `disabled`, the REASON is
   * preserved too. The auto-disable reason lives only on the existing row --
   * the freshly-read manifest knows nothing about it -- so a naive reconcile
   * wipes it and leaves an operator with a disabled provider and no
   * explanation for why.
   */
  it("keeps the auto-disable reason a re-read manifest cannot know", async () => {
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller");
    const [first] = await discoverFlowProviders();
    disableFlowProvider({ providerId: first.id, reason: "rate limit exceeded" });
    const [again] = await discoverFlowProviders();
    expect(again.lastError).toBe("rate limit exceeded");
  });

  it("clears a stale error once the provider is healthy again", async () => {
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller");
    const [first] = await discoverFlowProviders();
    setFlowProviderState({ providerId: first.id, state: "draft", lastError: "a poll failed" });
    const [again] = await discoverFlowProviders();
    expect(again.state).toBe("draft");
    expect(again.lastError).toBeNull();
  });

  it("keeps createdAt across a re-discovery and moves updatedAt", async () => {
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller");
    const [first] = await discoverFlowProviders();
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: webhook");
    const [again] = await discoverFlowProviders();
    expect(again.createdAt).toBe(first.createdAt);
    expect(again.kind).toBe("webhook");
  });

  /** An import brings a provider with the id it had on the other installation; a flow may name that id. */
  it("updates a provider whose row has an id of its own, and goes on to the next workspace", async () => {
    const other = join(directory, "ws-other");
    workspaceList.mockResolvedValue([
      { id: "ws-1", localPath: workspaceRoot },
      { id: "ws-2", localPath: other },
    ]);
    seedProvider({ id: "flow_provider_imported", workspaceId: "ws-1", name: "acme", state: "disabled", lastError: "rate limit" });
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: webhook");
    seedManifest(other, "news", "name: news\nkind: poller");

    const found = await discoverFlowProviders();

    expect(found.map((provider) => provider.name)).toEqual(["acme", "news"]);
    expect(getFlowProvider("flow_provider_imported")).toMatchObject({
      kind: "webhook",
      state: "disabled",
      lastError: "rate limit",
    });
    expect(listFlowProviders({ workspaceId: "ws-1" })).toHaveLength(1);
  });

  it("skips a directory with no PROVIDER.md, and dot-directories", async () => {
    mkdirSync(join(workspaceRoot, "trigger-providers", "empty"), { recursive: true });
    seedManifest(workspaceRoot, ".hidden", "name: hidden\nkind: poller");
    seedManifest(workspaceRoot, "real", "name: real\nkind: poller");
    expect((await discoverFlowProviders()).map((p) => p.name)).toEqual(["real"]);
  });

  it("answers empty when the workspace has no trigger-providers directory", async () => {
    expect(await discoverFlowProviders()).toEqual([]);
  });

  it("narrows to one workspace when asked", async () => {
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller");
    expect(await discoverFlowProviders({ workspaceId: "ws-other" })).toEqual([]);
    expect((await discoverFlowProviders({ workspaceId: "ws-1" })).length).toBe(1);
  });
});

describe("channel-adapter rows are owned by the adapter, not the lifecycle", () => {
  const adapterRow = (state: FlowProvider["state"]): FlowProvider => ({
    id: "flow_provider_channel_telegram",
    workspaceId: "*",
    name: "telegram",
    description: "telegram adapter",
    path: "config:1p.json",
    kind: "channel-message",
    state,
    manifestHash: "cfg-1",
    manifest: { channel: "telegram" },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    approvedAt: null,
    approvedBy: null,
    lastError: null,
    managedBy: "channel-adapter",
  });

  it("writes the row and forces managedBy to channel-adapter", () => {
    const written = upsertChannelAdapterProvider(adapterRow("active"));
    expect(written).toMatchObject({ managedBy: "channel-adapter", state: "active" });
  });

  /**
   * The difference from discovery, and the reason there are two upserts: an
   * adapter's `enabled` flag IS the authority, so this path OVERWRITES state
   * on every reconcile. Discovery preserves it; this one must not.
   */
  it("follows the adapter's enabled flag on every reconcile", () => {
    upsertChannelAdapterProvider(adapterRow("active"));
    expect(upsertChannelAdapterProvider(adapterRow("disabled")).state).toBe("disabled");
    expect(upsertChannelAdapterProvider(adapterRow("active")).state).toBe("active");
  });

  it("takes ownership of a row that was previously compiled-artifact", () => {
    seedProvider({
      id: "flow_provider_channel_telegram",
      name: "telegram",
      managedBy: "compiled-artifact",
    });
    expect(upsertChannelAdapterProvider(adapterRow("active")).managedBy).toBe("channel-adapter");
  });

  it("keeps the original createdAt when the row already existed", () => {
    upsertChannelAdapterProvider(adapterRow("active"));
    const first = getFlowProvider("flow_provider_channel_telegram")!;
    expect(upsertChannelAdapterProvider(adapterRow("disabled")).createdAt).toBe(first.createdAt);
  });
});

describe("the provider event log", () => {
  beforeEach(() => {
    seedProvider({ id: "p-1", name: "acme", workspaceId: "ws-1" });
  });

  it("refuses to record an event for a provider that does not exist", () => {
    expect(() =>
      recordFlowProviderEvent({ providerId: "nope", type: "x", payload: {}, state: "active" }),
    ).toThrow("provider not found: nope");
  });

  /**
   * The event's workspace comes from the PROVIDER row, never from the caller.
   * An emitter that could name its own workspace could write an event into a
   * workspace it has no claim on.
   */
  it("stamps the provider's workspace onto the event", () => {
    const event = recordFlowProviderEvent({
      providerId: "p-1",
      type: "acme.ticket",
      payload: { id: 1 },
      state: "active",
    });
    expect(event.workspaceId).toBe("ws-1");
    expect(event.id.startsWith("flow_provider_event_")).toBe(true);
  });

  it("hashes the event over provider, type, payload, dedupe key and time", () => {
    const base = { providerId: "p-1", type: "acme.ticket", state: "active" as const };
    const a = recordFlowProviderEvent({ ...base, payload: { id: 1 } });
    const same = recordFlowProviderEvent({ ...base, payload: { id: 1 } });
    expect(same.eventHash).toBe(a.eventHash);
    expect(recordFlowProviderEvent({ ...base, payload: { id: 2 } }).eventHash).not.toBe(
      a.eventHash,
    );
    expect(
      recordFlowProviderEvent({ ...base, payload: { id: 1 }, dedupeKey: "k" }).eventHash,
    ).not.toBe(a.eventHash);
    expect(
      recordFlowProviderEvent({ ...base, payload: { id: 1 }, occurredAt: "2026-08-30T00:00:00Z" })
        .eventHash,
    ).not.toBe(a.eventHash);
  });

  it("defaults the dispatch fields to empty rather than null", () => {
    const event = recordFlowProviderEvent({
      providerId: "p-1",
      type: "acme.ticket",
      payload: {},
      state: "draft",
    });
    expect(event).toMatchObject({
      matchedFlowNames: [],
      startedRunIds: [],
      droppedReason: null,
      occurredAt: null,
    });
  });

  it("records the dispatch outcome onto an existing event", () => {
    const event = recordFlowProviderEvent({
      providerId: "p-1",
      type: "acme.ticket",
      payload: {},
      state: "active",
    });
    const updated = updateFlowProviderEventDispatch({
      eventId: event.id,
      matchedFlowNames: ["triage"],
      startedRunIds: ["run-1"],
    });
    expect(updated).toMatchObject({ matchedFlowNames: ["triage"], startedRunIds: ["run-1"] });
  });

  it("refuses to record a dispatch against an event that does not exist", () => {
    expect(() =>
      updateFlowProviderEventDispatch({
        eventId: "nope",
        matchedFlowNames: [],
        startedRunIds: [],
      }),
    ).toThrow("provider event not found: nope");
  });

  it("lists newest first and clamps the limit into 1..1000", () => {
    for (const id of [1, 2, 3]) {
      recordFlowProviderEvent({
        providerId: "p-1",
        type: `acme.${id}`,
        payload: { id },
        state: "active",
      });
    }
    expect(listFlowProviderEvents({ providerId: "p-1", limit: 2 }).length).toBe(2);
    // A zero limit means one, not none -- the same clamp the run store uses.
    expect(listFlowProviderEvents({ providerId: "p-1", limit: 0 }).length).toBe(1);
    expect(listFlowProviderEvents({ providerId: "p-1", offset: -5 }).length).toBe(3);
  });

  it("counts events since a moment, and only the dispatched ones when asked", () => {
    const dispatched = recordFlowProviderEvent({
      providerId: "p-1",
      type: "acme.a",
      payload: {},
      state: "active",
    });
    recordFlowProviderEvent({ providerId: "p-1", type: "acme.b", payload: {}, state: "active" });
    updateFlowProviderEventDispatch({
      eventId: dispatched.id,
      matchedFlowNames: ["triage"],
      startedRunIds: ["run-1"],
    });
    const since = "2000-01-01T00:00:00.000Z";
    expect(countFlowProviderEventsSince({ providerId: "p-1", sinceIso: since })).toBe(2);
    expect(
      countFlowProviderEventsSince({ providerId: "p-1", sinceIso: since, startedOnly: true }),
    ).toBe(1);
    expect(
      countFlowProviderEventsSince({ providerId: "p-1", sinceIso: "2999-01-01T00:00:00.000Z" }),
    ).toBe(0);
  });
});

describe("provider runs", () => {
  let provider: FlowProvider;

  beforeEach(() => {
    provider = seedProvider({ id: "p-1", name: "acme", kind: "poller" });
  });

  it("starts running, inheriting the provider's kind", () => {
    const run = createFlowProviderRun({ provider, command: { argv: ["node", "run.js"] } });
    expect(run).toMatchObject({
      status: "running",
      kind: "poller",
      providerId: "p-1",
      workspaceId: "ws-1",
      restartCount: 0,
      stdout: "",
      stderr: "",
    });
    expect(run.id.startsWith("flow_provider_run_")).toBe(true);
  });

  it("takes an explicit kind and restart count over the provider's", () => {
    const run = createFlowProviderRun({
      provider,
      kind: "listener",
      restartCount: 3,
      command: {},
    });
    expect(run).toMatchObject({ kind: "listener", restartCount: 3 });
  });

  it("records the pid once the process exists", () => {
    const run = createFlowProviderRun({ provider, command: {} });
    expect(setFlowProviderRunPid(run.id, 4242).pid).toBe(4242);
    expect(setFlowProviderRunPid(run.id, null).pid).toBeNull();
  });

  it("appends output per stream and keeps only the last 64,000 characters", () => {
    const run = createFlowProviderRun({ provider, command: {} });
    appendFlowProviderRunOutput(run.id, "stdout", "hello ");
    const after = appendFlowProviderRunOutput(run.id, "stdout", "world");
    expect(after.stdout).toBe("hello world");
    expect(after.stderr).toBe("");
    const flooded = appendFlowProviderRunOutput(run.id, "stderr", "x".repeat(70_000));
    expect(flooded.stderr.length).toBe(64_000);
  });

  /**
   * Single-shot, and it matters: a supervisor that saw an exit AND a timeout
   * would otherwise overwrite the first, truer reason with the second.
   */
  it("finishes a run once and refuses to re-finish it", () => {
    const run = createFlowProviderRun({ provider, command: {} });
    const failed = finishFlowProviderRun({ runId: run.id, status: "failed", error: "exit 1" });
    expect(failed).toMatchObject({ status: "failed", lastError: "exit 1" });
    expect(failed.stoppedAt).not.toBeNull();
    const again = finishFlowProviderRun({ runId: run.id, status: "stopped", error: "timeout" });
    expect(again).toMatchObject({ status: "failed", lastError: "exit 1" });
  });

  it("answers null for a run it does not have", () => {
    expect(getFlowProviderRun("nope")).toBeNull();
  });

  it("filters runs by provider, workspace and status", () => {
    const a = createFlowProviderRun({ provider, command: {} });
    createFlowProviderRun({ provider, command: {} });
    finishFlowProviderRun({ runId: a.id, status: "completed" });
    expect(listFlowProviderRuns({ providerId: "p-1" }).length).toBe(2);
    expect(listFlowProviderRuns({ status: "running" }).length).toBe(1);
    expect(
      listFlowProviderRuns({ workspaceId: "ws-1", status: "completed" }).map((r) => r.id),
    ).toEqual([a.id]);
    expect(listFlowProviderRuns({ workspaceId: "ws-other" }).length).toBe(0);
  });
});

describe("the provider key-value state", () => {
  it("round-trips a value and answers null for a key it has never seen", () => {
    expect(getFlowProviderState("p-1", "cursor")).toBeNull();
    setFlowProviderStateValue("p-1", "cursor", { page: 3 });
    expect(getFlowProviderState("p-1", "cursor")).toEqual({ page: 3 });
  });

  it("overwrites on a second write rather than inserting a second row", () => {
    setFlowProviderStateValue("p-1", "cursor", { page: 3 });
    setFlowProviderStateValue("p-1", "cursor", { page: 4 });
    expect(getFlowProviderState("p-1", "cursor")).toEqual({ page: 4 });
  });

  it("keeps each provider's keys apart", () => {
    setFlowProviderStateValue("p-1", "cursor", "a");
    setFlowProviderStateValue("p-2", "cursor", "b");
    expect(getFlowProviderState("p-1", "cursor")).toBe("a");
    expect(getFlowProviderState("p-2", "cursor")).toBe("b");
  });

  /** OBSERVED: an undefined value is stored as null, not as a deletion. */
  it("stores undefined as null rather than removing the key", () => {
    setFlowProviderStateValue("p-1", "cursor", undefined);
    expect(getFlowProviderState("p-1", "cursor")).toBeNull();
    expect(deleteFlowProviderStateValue("p-1", "cursor")).toBe(1);
  });

  it("reports how many keys a delete removed", () => {
    expect(deleteFlowProviderStateValue("p-1", "absent")).toBe(0);
    setFlowProviderStateValue("p-1", "cursor", 1);
    expect(deleteFlowProviderStateValue("p-1", "cursor")).toBe(1);
    expect(getFlowProviderState("p-1", "cursor")).toBeNull();
  });
});

/**
 * A CONVERGED SWEEP MUST NOT WRITE (verify-51).
 *
 * Both upserts run on a timer -- channelProviderReconciler every 60 seconds,
 * discovery on every reconcile -- and both used to set `updatedAt` on every
 * tick, so a converged install rewrote every provider row once a minute for
 * ever. Verify-51 saw 4 then 8 rows "updated" within two minutes of boot while
 * a semantic diff of 18 rows x 12 fields showed nothing had changed. Same class
 * as the boot config writer this round removed.
 *
 * These assert on THE STORE'S WRITE PATH rather than on bytes: a byte
 * comparison would pass just as well if the row were rewritten with identical
 * content, which is precisely the thing being removed. The spy counts the
 * INSERT statements the registry prepares.
 */
describe("a converged reconcile writes nothing", () => {
  /** Count the INSERTs the registry prepares while `body` runs. */
  async function countProviderWrites(body: () => Promise<unknown> | unknown): Promise<number> {
    const db = getDb();
    const prepare = db.prepare.bind(db);
    let writes = 0;
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sqlText: string) => {
      if (sqlText.includes("INSERT INTO flow_providers")) writes += 1;
      return prepare(sqlText);
    }) as never);
    try {
      await body();
    } finally {
      spy.mockRestore();
    }
    return writes;
  }

  it("discovery writes once for a new provider and not again for an unchanged one", async () => {
    const workspaceRoot = join(directory, "ws");
    mkdirSync(workspaceRoot, { recursive: true });
    workspaceList.mockResolvedValue([{ id: "ws-1", localPath: workspaceRoot }]);
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller");

    expect(await countProviderWrites(() => discoverFlowProviders())).toBe(1);
    expect(await countProviderWrites(() => discoverFlowProviders())).toBe(0);
    expect(await countProviderWrites(() => discoverFlowProviders())).toBe(0);
  });

  it("leaves updatedAt alone across a converged discovery sweep", async () => {
    const workspaceRoot = join(directory, "ws");
    mkdirSync(workspaceRoot, { recursive: true });
    workspaceList.mockResolvedValue([{ id: "ws-1", localPath: workspaceRoot }]);
    seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller");
    const [first] = await discoverFlowProviders();
    const [again] = await discoverFlowProviders();
    expect(again.updatedAt).toBe(first.updatedAt);
  });

  it("writes and bumps updatedAt when a manifest field actually changes", async () => {
    vi.useFakeTimers();
    try {
      const workspaceRoot = join(directory, "ws");
      mkdirSync(workspaceRoot, { recursive: true });
      workspaceList.mockResolvedValue([{ id: "ws-1", localPath: workspaceRoot }]);
      seedManifest(workspaceRoot, "acme", "name: acme\nkind: poller");

      // The clock is driven explicitly: nowIso() has millisecond resolution and
      // both writes land inside the same millisecond on this machine, so a real
      // clock makes "updatedAt moved" unobservable even when the write happened
      // -- which is how the first version of this case failed while the write
      // count said 1.
      vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
      const [first] = await discoverFlowProviders();
      expect(first.updatedAt).toBe("2026-08-30T00:00:00.000Z");

      vi.setSystemTime(new Date("2026-08-30T00:01:00.000Z"));
      expect(await countProviderWrites(() => discoverFlowProviders())).toBe(0);
      expect((await discoverFlowProviders())[0].updatedAt).toBe("2026-08-30T00:00:00.000Z");

      vi.setSystemTime(new Date("2026-08-30T00:02:00.000Z"));
      seedManifest(workspaceRoot, "acme", "name: acme\nkind: webhook");
      expect(await countProviderWrites(() => discoverFlowProviders())).toBe(1);
      const [changed] = await discoverFlowProviders();
      expect(changed.kind).toBe("webhook");
      expect(changed.updatedAt).toBe("2026-08-30T00:02:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the channel-adapter upsert writes once, then not again for the same row", async () => {
    const row = (): FlowProvider => ({
      id: "flow_provider_channel_telegram",
      workspaceId: "*",
      name: "telegram",
      description: "telegram adapter",
      path: "config:1p.json",
      kind: "channel-message",
      state: "active",
      manifestHash: "cfg-1",
      manifest: { channel: "telegram" },
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
      approvedAt: null,
      approvedBy: null,
      lastError: null,
      managedBy: "channel-adapter",
    });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
      expect(await countProviderWrites(() => upsertChannelAdapterProvider(row()))).toBe(1);

      // A minute later, the same adapter config: no write, no new timestamp.
      vi.setSystemTime(new Date("2026-08-30T00:01:00.000Z"));
      expect(await countProviderWrites(() => upsertChannelAdapterProvider(row()))).toBe(0);
      expect(getFlowProvider("flow_provider_channel_telegram")!.updatedAt).toBe(
        "2026-08-30T00:00:00.000Z",
      );

      // The adapter's enabled flag flipping IS a change, and must still write.
      vi.setSystemTime(new Date("2026-08-30T00:02:00.000Z"));
      expect(
        await countProviderWrites(() =>
          upsertChannelAdapterProvider({ ...row(), state: "disabled" }),
        ),
      ).toBe(1);
      const disabled = getFlowProvider("flow_provider_channel_telegram")!;
      expect(disabled.state).toBe("disabled");
      expect(disabled.updatedAt).toBe("2026-08-30T00:02:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The control that the counter counts: without it, a spy aimed at the wrong
   * SQL would report zero writes for every case above and they would all pass.
   */
  it("counts a write when one plainly happens", async () => {
    expect(
      await countProviderWrites(() =>
        upsertChannelAdapterProvider({
          id: "flow_provider_control",
          workspaceId: "*",
          name: "control",
          description: null,
          path: "config:1p.json",
          kind: "channel-message",
          state: "active",
          manifestHash: "cfg-control",
          manifest: {},
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
          approvedAt: null,
          approvedBy: null,
          lastError: null,
          managedBy: "channel-adapter",
        }),
      ),
    ).toBe(1);
  });
});
