import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  discoverFlowProviders,
  upsertChannelAdapterProvider,
  type FlowProvider,
} from "../../runtime/src/flowdown/store/provider-registry.js";
import {
  buildProviderApprovalSummary,
  rejectChannelAdapterLifecycle,
} from "../../runtime/src/flowdown/runtime/provider-approval.js";

/**
 * Direct pins for the approval summary, which was private to
 * flowProviderRuntime.ts and could only be reached through an RPC until it
 * moved. The rule worth pinning is that `ready` is "no check BLOCKS" -- a warn
 * is advice. Every check is also a sentence an operator reads, so the severity
 * and the id are the contract, not the prose.
 */

let tmpDir: string;
let workspaceDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-provider-approval-"));
  workspaceDir = nodePath.join(tmpDir, "workspace");
  nodeFs.mkdirSync(workspaceDir, { recursive: true });
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
  insertWorkspace("ws_test", workspaceDir);
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeProvider(
  name: string,
  opts: { description?: string; eventTypes?: string[]; script?: boolean } = {},
): void {
  const dir = nodePath.join(workspaceDir, "trigger-providers", name);
  nodeFs.mkdirSync(dir, { recursive: true });
  const eventTypes = opts.eventTypes ?? ["email.received"];
  const description =
    opts.description
    ?? "Watches the support inbox for unread email and emits one event for each new message.";
  nodeFs.writeFileSync(
    nodePath.join(dir, "PROVIDER.md"),
    [
      "---",
      `name: ${name}`,
      "kind: poller",
      "state: draft",
      ...(description ? [`description: ${description}`] : []),
      "eventTypes:",
      ...eventTypes.map((t) => `  - ${t}`),
      "---",
      "",
      "# Provider",
      "",
    ].join("\n"),
  );
  if (opts.script) nodeFs.writeFileSync(nodePath.join(dir, "provider.mjs"), "export default {};\n");
}

function insertWorkspace(id: string, localPath: string): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, isManual, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`,
    )
    .run(id, "ws-test", "Test Workspace", "Approval test workspace", localPath, now, now);
}

async function summaryFor(name: string) {
  const discovered = await discoverFlowProviders({ workspaceId: "ws_test" });
  const provider = discovered.find((p) => p.name === name);
  if (!provider) throw new Error(`provider ${name} was not discovered`);
  return buildProviderApprovalSummary(provider.id);
}

function severity(summary: { checks: Array<{ id: string; severity: string }> }, id: string) {
  const check = summary.checks.find((c) => c.id === id);
  if (!check) throw new Error(`no ${id} check; got ${summary.checks.map((c) => c.id).join(", ")}`);
  return check.severity;
}

describe("buildProviderApprovalSummary", () => {
  it("refuses an unknown provider, quoting the id", async () => {
    await expect(buildProviderApprovalSummary("ws_test:nope")).rejects.toThrow(
      /provider not found: ws_test:nope/u,
    );
  });

  /** A short description blocks: an operator approving a provider needs to know what it is. */
  it("blocks on a description shorter than forty characters", async () => {
    writeProvider("terse", { description: "Reads mail.", script: true });
    const summary = await summaryFor("terse");
    expect(severity(summary, "description")).toBe("block");
    expect(summary.ready).toBe(false);
  });

  it("blocks when no event types are declared", async () => {
    writeProvider("silent", { eventTypes: [], script: true });
    const summary = await summaryFor("silent");
    expect(severity(summary, "event-types")).toBe("block");
    expect(summary.ready).toBe(false);
  });

  /**
   * A poller with no runnable program cannot emit anything, so the missing
   * entry point blocks. (A webhook provider only gets a warn there, because an
   * external endpoint may be the emitter.)
   */
  it("blocks a poller with no provider program", async () => {
    writeProvider("no-script");
    const summary = await summaryFor("no-script");
    expect(severity(summary, "artifact")).toBe("block");
    expect(summary.ready).toBe(false);
  });

  /**
   * The readiness rule: warns do not block. A provider with a script but no
   * dry-run sample still blocks on `sample`, and the credential and
   * allowed-hosts advice is warn-level.
   */
  it("treats missing credentials and hosts as advice, not refusal", async () => {
    writeProvider("scripted", { script: true });
    const summary = await summaryFor("scripted");
    expect(severity(summary, "credentials")).toBe("warn");
    expect(severity(summary, "allowed-hosts")).toBe("warn");
    expect(severity(summary, "sample")).toBe("block");
    expect(summary.ready).toBe(false);
    expect(summary.ready).toBe(summary.checks.every((c) => c.severity !== "block"));
  });

  it("reports what it found on disk", async () => {
    writeProvider("scripted", { script: true });
    const summary = await summaryFor("scripted");
    expect(summary.hasProviderScript).toBe(true);
    expect(summary.hasBuildReport).toBe(false);
    expect(summary.hasSuccessfulSample).toBe(false);
    expect(summary.eventTypes).toEqual(["email.received"]);
  });

  /**
   * Channel-adapter providers short-circuit the whole dance: they are approved
   * by their presence in 1p.json, so there is nothing to sample.
   */
  it("passes a channel-adapter provider without checking for an artifact", async () => {
    upsertChannelAdapterProvider({
      id: "ws_test:telegram",
      workspaceId: "ws_test",
      name: "telegram",
      kind: "webhook",
      state: "active",
      managedBy: "channel-adapter",
      path: nodePath.join(workspaceDir, "telegram", "PROVIDER.md"),
      manifest: { eventTypes: ["channel.message"] },
      manifestHash: "adapter-fixture",
      description: "The Player One channel adapter for Telegram.",
    } as unknown as FlowProvider);

    const summary = await buildProviderApprovalSummary("ws_test:telegram");

    expect(summary.ready).toBe(true);
    expect(summary.checks.map((c) => c.id)).toEqual(["channel-adapter"]);
    expect(summary.hasProviderScript).toBe(false);
    expect(summary.requiredCredentials).toEqual([]);
  });
});

describe("rejectChannelAdapterLifecycle", () => {
  it("is a no-op for a provider the adapter does not manage", () => {
    expect(() =>
      rejectChannelAdapterLifecycle({ managedBy: undefined } as never, "start"),
    ).not.toThrow();
  });

  it("refuses the operation for a channel-adapter provider, naming where to manage it", () => {
    expect(() =>
      rejectChannelAdapterLifecycle(
        { managedBy: "channel-adapter", name: "telegram" } as never,
        "start",
      ),
    ).toThrow(/flow\.providers\.start is not supported.*openclaw\.json/su);
  });
});
