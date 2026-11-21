import {
  type NodeProcessStreamDeps,
  type NodeProcessStream,
  openNodeProcessStream,
} from "../../infra/node-process-stream-client.js";
import { readSidekickModeFromCaps } from "../../infra/sidekick-mode.js";
import {
  SIDEKICK_PROCESS_STREAM_VERBS,
  sidekickNodeServesProcessStreams,
} from "../../infra/sidekick-process-stream.js";

/**
 * The ACP client's transport to a harness on another computer: the harness's
 * adapter runs there under Sidekick, and its stdin and stdout come back over
 * the WebSocket Sidekick already holds, as a process stream (plan "Harness
 * agents", decision 10: Sidekick is the one way to reach another machine).
 * Model traffic goes from that computer to the instance's public address;
 * Arc's own tools travel inside the ACP connection (decision 11).
 *
 * Contract 5 of the harness agents round names the interface,
 * `runtime/src/acp/harness-client/transport.ts`. Until lane B's file lands it
 * is declared here by shape, and this class is written to it; on that rebase
 * the two types below become an import and `implements AcpTransport`.
 */
export type AcpTransportLaunch = { command: string; args: string[]; env: Record<string, string>; cwd: string };
export type AcpTransportProcess = {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stop(): Promise<void>;
  exited: Promise<number | null>;
};

/** What the transport needs to know about the computer, as the node registry has it now. */
export type SidekickTransportNode = {
  displayName?: string;
  caps?: readonly string[];
  commands?: readonly string[];
};

export type SidekickTransportDeps = NodeProcessStreamDeps & {
  node: (nodeId: string) => SidekickTransportNode | undefined;
};

/** Why a harness was not started on that computer. Its code is stable; its message is for a person. */
export class SidekickTransportRefusal extends Error {
  constructor(
    readonly code: "NOT_CONNECTED" | "NO_PROCESS_STREAMS" | "NOT_FULL_ACCESS" | "NOT_ALLOWED",
    message: string,
  ) {
    super(message);
  }
}

export class SidekickTransport {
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
  async open(launch: AcpTransportLaunch): Promise<AcpTransportProcess & { stream: NodeProcessStream }> {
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
    const mode = readSidekickModeFromCaps(node.caps);
    if (mode !== "full-access") {
      throw new SidekickTransportRefusal(
        "NOT_FULL_ACCESS",
        `Sidekick on ${name} is not in Full access, which a harness needs. Its owner chooses Full access there.`,
      );
    }
    // The operator's node command policy (`gateway.nodes.denyCommands`)
    // applies to a stream as it does to any node command.
    for (const verb of SIDEKICK_PROCESS_STREAM_VERBS) {
      const verdict = this.deps.allowed?.(this.nodeId, verb);
      if (verdict && !verdict.ok) {
        throw new SidekickTransportRefusal(
          "NOT_ALLOWED",
          `This gateway's node command policy does not let ${verb} reach ${name} (${verdict.reason}).`,
        );
      }
    }
    const stream = await openNodeProcessStream(this.deps, this.nodeId, launch);
    return { stdin: stream.stdin, stdout: stream.stdout, stop: stream.stop, exited: stream.exited, stream };
  }
}
