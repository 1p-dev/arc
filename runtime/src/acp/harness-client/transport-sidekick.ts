import {
  type NodeProcessStreamDeps,
  type NodeProcessStream,
  openNodeProcessStream,
} from "../../infra/node-process-stream-client.js";
import { readSidekickModeFromCaps } from "../../infra/sidekick-mode.js";
import {
  SIDEKICK_PROCESS_STREAM_RELAY_VERBS,
  SIDEKICK_PROCESS_STREAM_VERBS,
  sidekickNodeServesProcessStreamOpenKeys,
  sidekickNodeServesProcessStreamRelay,
  sidekickNodeServesProcessStreams,
} from "../../infra/sidekick-process-stream.js";
import { platformOf } from "../../machines/platform.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "./transport.js";

/**
 * The ACP client's transport to a harness on another computer: the harness's
 * adapter runs there under Sidekick, and its stdin and stdout come back over
 * the WebSocket Sidekick already holds, as a process stream (plan "Harness
 * agents", decision 10: Sidekick is the one way to reach another machine).
 * Model traffic goes from that computer to the instance's public address;
 * Arc's own tools travel inside the ACP connection (Claude Code) or through
 * the stream's relay socket, which Arc's MCP bridge there connects to (every
 * other harness; `arc-mcp.ts`), so no key that opens them reaches the computer.
 *
 * Contract 5 of the harness agents round names the interface it implements
 * (`transport.ts`); the client chooses it for a harness agent whose machine is
 * a paired computer (`agents/harness-permissions/computer.ts`).
 */

/** What the transport needs to know about the computer, as the node registry has it now. */
export type SidekickTransportNode = {
  displayName?: string;
  platform?: string;
  caps?: readonly string[];
  commands?: readonly string[];
};

export type SidekickTransportDeps = NodeProcessStreamDeps & {
  node: (nodeId: string) => SidekickTransportNode | undefined;
};

/** Why a harness was not started on that computer. Its code is stable; its message is for a person. */
export class SidekickTransportRefusal extends Error {
  constructor(
    readonly code:
      | "NOT_CONNECTED"
      | "NO_PROCESS_STREAMS"
      | "NO_RELAY"
      | "NO_OPEN_KEYS"
      | "NOT_FULL_ACCESS"
      | "NOT_ALLOWED",
    message: string,
  ) {
    super(message);
  }
}

export class SidekickTransport implements AcpTransport {
  constructor(
    private readonly nodeId: string,
    private readonly deps: SidekickTransportDeps,
  ) {}

  /**
   * Start the harness's adapter on the computer. Refused before anything is
   * sent when the computer is not connected, when its Sidekick is older than
   * process streams, or when it is not in Full access; the computer's own gate
   * refuses again if its access drops in between.
   */
  async open(launch: AcpLaunch): Promise<AcpChannel & { stream: NodeProcessStream }> {
    try {
      const node = this.deps.node(this.nodeId);
      const name = node?.displayName?.trim() || "the computer";
      if (!node || !this.deps.connected(this.nodeId)) {
        throw new SidekickTransportRefusal(
          "NOT_CONNECTED",
          `${name} is not connected, so the harness cannot start there.`,
        );
      }
      if (!sidekickNodeServesProcessStreams(node)) {
        throw new SidekickTransportRefusal(
          "NO_PROCESS_STREAMS",
          `Sidekick on ${name} is too old to run a harness: it does not carry process streams. Update Sidekick there.`,
        );
      }
      if (launch.relay && !sidekickNodeServesProcessStreamRelay(node)) {
        throw new SidekickTransportRefusal(
          "NO_RELAY",
          `Sidekick on ${name} is too old to carry Arc's MCP for a harness: it makes no relay socket. Update Sidekick there.`,
        );
      }
      if (launch.keys && launch.keys.length > 0 && !sidekickNodeServesProcessStreamOpenKeys(node)) {
        throw new SidekickTransportRefusal(
          "NO_OPEN_KEYS",
          `Sidekick on ${name} is too old to receive key files at stream open. Update Sidekick there.`,
        );
      }
      const mode = readSidekickModeFromCaps(node.caps);
      if (mode !== "full-access") {
        throw new SidekickTransportRefusal(
          "NOT_FULL_ACCESS",
          `Sidekick on ${name} is not in Full access, which a harness needs. Its owner chooses Full access there.`,
        );
      }
      // The operator's node command policy (`gateway.nodes.denyCommands`)
      // applies to a stream as it does to any node command.
      for (const verb of [
        ...SIDEKICK_PROCESS_STREAM_VERBS,
        ...(launch.relay ? SIDEKICK_PROCESS_STREAM_RELAY_VERBS : []),
      ]) {
        const verdict = this.deps.allowed?.(this.nodeId, verb);
        if (verdict && !verdict.ok) {
          throw new SidekickTransportRefusal(
            "NOT_ALLOWED",
            `This gateway's node command policy does not let ${verb} reach ${name} (${verdict.reason}).`,
          );
        }
      }
      const relayKind = platformOf(node.platform) === "windows" ? "pipe" : "unix";
      const stream = await openNodeProcessStream(
        this.deps,
        this.nodeId,
        launch.relay ? { ...launch, relay: { ...launch.relay, kind: relayKind } } : launch,
      );
      return {
        stdin: stream.stdin,
        stdout: stream.stdout,
        stop: stream.stop,
        exited: stream.exited,
        stderrTail: stream.stderrTail,
        keyFiles: { putKey: stream.putKey, removeKey: stream.removeKey },
        ...(stream.relayPath ? { relayPath: stream.relayPath } : {}),
        ...(stream.openKeyPaths ? { openKeyPaths: stream.openKeyPaths } : {}),
        stream,
      };
    } finally {
      if (launch.keys) {
        for (const entry of launch.keys) {
          entry.data.fill(0);
        }
      }
    }
  }
}
