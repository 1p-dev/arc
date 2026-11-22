import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { answerHarnessSessionMcp, HARNESS_TOOLS_CHANGED_NOTICE } from "./in-process.js";

/**
 * The real MCP client joined to Arc's MCP door inside the gateway (`in-process.ts`) as a harness session's bridge
 * reaches it: each message it sends is answered as `sessionKey`, and a session without a credential is answered the way
 * the relay answers one (`arc-mcp-relay.ts`), which also says when an answer changed the session's tool list.
 */
class HarnessSessionDoorTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;

  constructor(private readonly sessionKey: string) {}

  async start(): Promise<void> {}

  async close(): Promise<void> {
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const answer = await answerHarnessSessionMcp({ sessionKey: this.sessionKey, message });
    if (answer.kind === "none") {
      if ("id" in message && "method" in message) {
        this.onmessage?.({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32002, message: "This session has no Player One MCP now." },
        });
      }
      return;
    }
    if (answer.message) {
      this.onmessage?.(answer.message);
    }
    // As the relay does: a load that changed the session's tool list is followed by the notice.
    if (answer.toolsChanged) {
      this.onmessage?.(HARNESS_TOOLS_CHANGED_NOTICE);
    }
  }
}

export async function connectHarnessSession(sessionKey: string): Promise<Client> {
  const client = new Client({ name: "harness-session-door-test", version: "1.0.0" });
  await client.connect(new HarnessSessionDoorTransport(sessionKey));
  return client;
}
