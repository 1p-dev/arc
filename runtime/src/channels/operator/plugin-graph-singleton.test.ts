/**
 * The operator channel's injected state must be ONE set per process.
 *
 * The plugin loader aliases `easy/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime this registry is
 * evaluated a second time in a graph of its own. That second graph is not
 * hypothetical here -- it is the production arrangement:
 * `channels/operator/setup.ts` installs the config reader, the
 * outbound sender and the three return adapters through the
 * `easy-operator-channel` seam, in the PLUGIN's graph, while the eleven
 * `operator.*` core handlers call `askOperator`, `listOperatorRequests` and the
 * action-claim verbs in the runtime's.
 *
 * Two copies would not fail loudly, which is why this is asserted rather than
 * assumed:
 *
 *  - the SENDER: `askOperator` from a core handler would find none and report
 *    `sender_not_wired` per external channel while still succeeding on the
 *    in-app mirror -- the bell keeps working, Telegram quietly stops;
 *  - the CONFIG READER: `readConfig` falls back to `{channels:{}, routing:{}}`,
 *    so every routing tier resolves to in-app only and
 *    `isConfiguredOperatorChannelTarget` decides the operator's own chat is not
 *    a configured target, silently ending reply correlation;
 *  - the ADAPTERS: `inbound_claim` looks one up per inbound and the terminal
 *    `onCancel` fan-out reads the same map, so a split leaves channel-native
 *    return plumbing bound after the request is answered;
 *  - the SOURCE CALLBACKS: a flow or job registered in one graph would never be
 *    told its request was answered.
 *
 * Both directions, with data unique per case: the state is process-global by
 * construction, so a shared fixture would let one case pass on another's write.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../easy-db/orchestration-store.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import type { OperatorChannelReturnAdapter } from "./adapters/contract.js";
import { inAppAdapter } from "./adapters/in-app.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorChannelAdapter,
  getOperatorRequest,
  isConfiguredOperatorChannelTarget,
  listOperatorChannelAdapters,
  registerOperatorChannelAdapter,
  registerOperatorSourceCallback,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
} from "./registry.js";

type PluginSdkOperatorChannel = typeof import("../../channels/operator/adapters/in-app.js") &
  typeof import("../../channels/operator/registry.js");
type OrchestrationDbModule = typeof import("../../easy-db/orchestration-store.js");

const HERE = path.dirname(fileURLToPath(import.meta.url));

let pluginGraph: PluginSdkOperatorChannel;
let pluginOrchestrationDb: OrchestrationDbModule;
let root: string;

function stubAdapter(id: string): OperatorChannelReturnAdapter {
  return {
    id,
    enabled: () => true,
    async onInbound() {
      return { matched: false };
    },
  };
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-two-graphs-"));

  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of the registry in its graph.
  expect(aliasMap["easy/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = Object.assign(
    {},
    (await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "channels", "operator", "adapters", "in-app.ts"),
    )) as object,
    (await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "channels", "operator", "registry.ts"),
    )) as object,
  ) as PluginSdkOperatorChannel;

  // Under vitest the orchestration store defaults to `:memory:`, one per module
  // graph, so the two graphs would never see each other's rows and every case
  // below would fail for a reason that has nothing to do with the singleton.
  // Point both graphs at one file, the way one runtime process has one
  // orchestration.db.
  pluginOrchestrationDb = (await jiti.import(
    path.join(HERE, "..", "..", "easy-db", "orchestration-store.ts"),
  )) as OrchestrationDbModule;
  const dbPath = path.join(root, "orchestration.db");
  setOrchestrationDbPathForTests(dbPath);
  pluginOrchestrationDb.setOrchestrationDbPathForTests(dbPath);
});

afterEach(() => {
  // Both halves, always. Clearing only core's would leave the plugin graph's
  // copy standing and make the next case pass on a stale registration -- which
  // is the very failure this file exists to detect.
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  pluginGraph.setOperatorConfigReader(null);
  pluginGraph.setOperatorOutboundSender(null);
  pluginGraph.clearOperatorChannelAdapters();
});

afterAll(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  try {
    pluginOrchestrationDb.closeOrchestrationDb();
    pluginOrchestrationDb.setOrchestrationDbPathForTests(null);
  } catch {
    /* the plugin graph may already have closed it */
  }
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("the operator registry is one set of state per process", () => {
  it("evaluates the registry twice -- the premise, not the claim", () => {
    // If jiti resolved to the same module object the assertions below would all
    // hold trivially. They must be different instances of the same source.
    expect(pluginGraph.askOperator).not.toBe(askOperator);
  });

  it("carries the outbound sender the PLUGIN graph installed into core's askOperator", async () => {
    const sent: Array<{ channel: string; text: string }> = [];
    pluginGraph.setOperatorOutboundSender(async ({ channel, text }) => {
      sent.push({ channel, text });
      return { ok: true, messageId: "m-plugin", conversationId: "c-1" };
    });
    pluginGraph.setOperatorConfigReader(() => ({
      channels: { telegram: [{ chat_id: "tg-plugin-installs" }] },
      routing: { normal: ["telegram"] },
    }));

    const result = await askOperator({
      question: "installed in the plugin graph",
      source: { kind: "agent", agentId: "two-graphs-a" },
    });

    expect(result.failedChannels).toEqual([]);
    expect(result.notifiedChannels).toEqual(["telegram", "in-app"]);
    expect(sent.map((s) => s.channel)).toEqual(["telegram"]);
  });

  it("carries the sender CORE installed into the plugin graph's askOperator", async () => {
    const sent: string[] = [];
    setOperatorOutboundSender(async ({ channel }) => {
      sent.push(channel);
      return { ok: true, messageId: "m-core", conversationId: "c-2" };
    });
    setOperatorConfigReader(() => ({
      channels: { slack: [{ user_id: "sl-core-installs" }] },
      routing: { normal: ["slack"] },
    }));

    const result = await pluginGraph.askOperator({
      question: "installed in core",
      source: { kind: "agent", agentId: "two-graphs-b" },
    });

    expect(result.failedChannels).toEqual([]);
    expect(sent).toEqual(["slack"]);
  });

  it("shows the split it is guarding against, by clearing one half", async () => {
    // The control. With the sender cleared from EITHER graph, askOperator in
    // the other reports exactly the silent failure described at the top:
    // in-app succeeds, the external channel answers `sender_not_wired`.
    pluginGraph.setOperatorConfigReader(() => ({
      channels: { telegram: [{ chat_id: "tg-control" }] },
      routing: { normal: ["telegram"] },
    }));
    setOperatorOutboundSender(null);

    const result = await askOperator({
      question: "no sender anywhere",
      source: { kind: "agent", agentId: "two-graphs-c" },
    });

    expect(result.notifiedChannels).toEqual(["in-app"]);
    expect(result.failedChannels).toEqual([{ channel: "telegram", error: "sender_not_wired" }]);
  });

  it("shares the config reader, so reply correlation sees the same targets", () => {
    pluginGraph.setOperatorConfigReader(() => ({
      channels: { telegram: [{ chat_id: "tg-shared-config", account: "acct-1" }] },
      routing: {},
    }));

    expect(
      isConfiguredOperatorChannelTarget({
        channel: "telegram",
        accountId: "acct-1",
        conversationId: "tg-shared-config",
      }),
    ).toBe(true);
    expect(
      pluginGraph.isConfiguredOperatorChannelTarget({
        channel: "telegram",
        accountId: "acct-1",
        conversationId: "tg-shared-config",
      }),
    ).toBe(true);

    // Control: a conversation the reader does not name is refused in both.
    expect(isConfiguredOperatorChannelTarget({ channel: "telegram", conversationId: "tg-stranger" })).toBe(false);
  });

  it("shares the adapter registry in both directions", () => {
    pluginGraph.registerOperatorChannelAdapter(pluginGraph.inAppAdapter);
    registerOperatorChannelAdapter(stubAdapter("signal"));

    expect(getOperatorChannelAdapter("in-app")).not.toBeNull();
    expect(pluginGraph.getOperatorChannelAdapter("signal")).not.toBeNull();
    expect(
      listOperatorChannelAdapters()
        .map((a) => a.id)
        .toSorted(),
    ).toEqual(["in-app", "signal"]);
    expect(
      pluginGraph
        .listOperatorChannelAdapters()
        .map((a) => a.id)
        .toSorted(),
    ).toEqual(["in-app", "signal"]);

    // The plugin graph's in-app adapter and core's are different objects from
    // the same source, so the shared map is holding one registration by id
    // rather than two.
    expect(pluginGraph.inAppAdapter).not.toBe(inAppAdapter);
  });

  it("runs the terminal onCancel across the graph boundary", async () => {
    const cancelled: string[] = [];
    pluginGraph.setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    pluginGraph.registerOperatorChannelAdapter({
      id: "in-app",
      enabled: () => true,
      async onInbound() {
        return { matched: false };
      },
      async onCancel({ reason }) {
        cancelled.push(reason);
      },
    });

    const { requestId } = await askOperator({
      question: "terminal fan-out",
      source: { kind: "agent", agentId: "two-graphs-d" },
    });
    await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });

    expect(cancelled).toEqual(["answered"]);
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered" });
  });

  it("delivers an answer recorded in core to a source callback registered in the plugin graph", async () => {
    const handled: string[] = [];
    pluginGraph.setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    pluginGraph.registerOperatorSourceCallback("webhook", async (_source, request) => {
      handled.push(request.answer ?? "");
      return { handled: true };
    });

    const { requestId } = await askOperator({
      question: "who answers?",
      source: { kind: "webhook", webhookId: "wh-two-graphs" },
    });
    const result = await respondToOperatorRequest({
      requestId,
      answer: "the plugin graph does",
      via: "in-app",
    });

    expect(result.sourceHandled).toBe(true);
    expect(handled).toEqual(["the plugin graph does"]);
  });

  it("shares the open-chat roster reader, so #477 refuses in both graphs", async () => {
    pluginGraph.setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    pluginGraph.setOpenChatAgentExistsReaderForTests((agentId) => agentId === "known-agent");
    try {
      await expect(
        askOperator({
          question: "x",
          source: { kind: "agent", agentId: "two-graphs-e" },
        }),
      ).resolves.toBeTruthy();

      // The reader was installed in the plugin graph; core's notifyOpenChat
      // must consult it, or an unknown agent id mints a dead-end nudge.
      const { notifyOpenChat } = await import("./registry.js");
      await expect(notifyOpenChat({ prompt: "go", agentId: "ghost-agent" })).rejects.toThrow(
        'unknown agent id "ghost-agent"',
      );
      await expect(notifyOpenChat({ prompt: "go", agentId: "known-agent" })).resolves.toMatchObject({
        deduplicated: false,
      });
    } finally {
      pluginGraph.setOpenChatAgentExistsReaderForTests(null);
    }
  });
});
