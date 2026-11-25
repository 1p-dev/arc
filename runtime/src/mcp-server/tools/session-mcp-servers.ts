import { z } from "zod";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import {
  listAgentOwnMcpServers,
  OPERATOR_APPROVAL_PREFIX,
  putAgentOwnMcpServer,
  removeAgentOwnMcpServer,
} from "../../agents/harness-mcp-own-store.js";
import { checkOwnMcpServer } from "../../agents/harness-mcp-own.js";
import { readHarnessAgentMcpServers } from "../../agents/harness-mcp-selection.js";
import { ownMcpServerNeedsOperator } from "../../agents/harness-permissions/index.js";
import { askForAccess } from "../../agents/tools/permission-request-tool.js";
import { defineMcpSessionTool, McpToolError } from "../tool-definition.js";

/**
 * `mcp_servers` for a harness agent's own session (harness agents plan,
 * decision 13: "a harness agent may add a server for itself, with Frank's yes
 * for any that needs a secret"). Served on a harness session's credential and
 * nowhere else (`server.runtime.ts`).
 *
 * ITS OWN, AND NOBODY ELSE'S. The agent is the credential's (`actor.agentId`),
 * never an argument: the tool takes no agent to act for, and the card it may
 * raise is for the asking agent alone (`permissionRequestKindIsSelfOnly`). A
 * server goes to the agent's own list (`agents/harness-mcp-own-store.ts`),
 * which only its sessions are given; the registry (`mcp.servers`) stays the
 * operator's and agent admins'.
 *
 * A KEY, OR A COMMAND OUTSIDE THE SANDBOX, GOES TO THE OPERATOR FIRST
 * (`agents/harness-permissions/mcp-servers.ts`). A server that names a
 * `vault:{id}`, and a local one for an agent that may not change anything
 * (its folder only, or nothing: it would run outside the harness's folder
 * sandbox and its read-only setting), is put to the operator on a permission card in this
 * chat and added only on their yes, exactly as the card shows it; any other
 * server is added at once, once the one check passes (`checkOwnMcpServer`). A literal key is never
 * taken: it belongs in the Vault. Only a turn that may reach the operator's
 * own machines asks (`askForAccess`), so a contact's or another instance's
 * message cannot have the harness ask on its behalf.
 */

const STANDING_REFUSAL =
  "This session no longer stands as Player One started it: the session has ended, or its harness was switched off. Nothing was changed.";

const DESCRIPTION =
  "Your own MCP servers, which only your sessions are given, from your next session. list shows them and the registry servers you are given. " +
  "add takes name and server: a local server is { command, args, env } started with npx, uvx or bunx, a remote one { url (https), headers }. " +
  "A key is never written in: use a Vault reference, vault:{id}, as an env or header value. A server that holds a key, and a local one unless you may change anything, waits for the operator's yes on a card: give a reason. " +
  "Paths name only places inside your home. remove takes name. Prefer a CLI when one does the job.";

export const SESSION_MCP_SERVERS_TOOL = defineMcpSessionTool({
  name: "mcp_servers",
  description: DESCRIPTION,
  inputSchema: {
    action: z.enum(["list", "add", "remove"]).describe("What to do."),
    name: z.string().trim().min(1).max(64).optional().describe("add, remove: the server's name in your own list."),
    server: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("add: the server's entry, local { command, args, env } or remote { url, headers }."),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("add, for a server that waits for the operator: why you need it, one sentence they read on the card."),
  },
  async run(ctx, args) {
    const { actor } = ctx;
    actor.requireStanding(STANDING_REFUSAL);
    const agentId = actor.agentId;
    if (args.action === "list") {
      const own = listAgentOwnMcpServers(agentId).map((server) => ({
        name: server.name,
        kind: typeof server.entry.url === "string" ? "remote" : "local",
        approvedByOperator: server.approval.startsWith(OPERATOR_APPROVAL_PREFIX),
      }));
      const registry = readHarnessAgentMcpServers(agentId);
      return {
        text: `${own.length} server${own.length === 1 ? "" : "s"} of your own, and ${registry.length} from the registry.`,
        structured: { own, registry },
      };
    }
    const name = args.name;
    if (!name) {
      throw new McpToolError("invalid_argument", `${args.action} needs name.`);
    }
    if (args.action === "remove") {
      const removed = await removeAgentOwnMcpServer(agentId, name);
      return {
        text: removed
          ? `Removed ${name} from your own servers, from your next session.`
          : `You have no server of your own named ${name}.`,
        structured: { status: removed ? "removed" : "absent", name },
      };
    }
    const checked = checkOwnMcpServer({ agentId, name, server: args.server });
    if (!checked.ok) {
      throw new McpToolError("invalid_argument", `Not added: ${checked.reason}.`);
    }
    // A key, or a local server for an agent that may not change anything, waits for the operator
    // (`harness-permissions/mcp-servers.ts`). An agent with no harness row is refused by the check above.
    const row = getAgentHarness(agentId);
    const reach = { reach: row?.reach ?? "folder", readOnly: row?.readOnly ?? true } as const;
    if (!ownMcpServerNeedsOperator(checked, reach)) {
      await putAgentOwnMcpServer({ agentId, name: checked.name, entry: checked.entry, approval: "none" });
      return {
        text: `Added ${checked.name} to your own servers. Your next session is given it.`,
        structured: { status: "added", name: checked.name, kind: checked.kind },
      };
    }
    if (!args.reason) {
      throw new McpToolError(
        "invalid_argument",
        "Not asked: this server waits for the operator's yes (it holds a key, or it runs a command and you may not change anything), so give a reason, one sentence they read on the card.",
      );
    }
    const turn = actor.turn();
    const asked = await askForAccess({
      requesterId: agentId,
      change: { kind: "mcp-server", name: checked.name, serverKind: checked.kind, server: checked.entry },
      reason: args.reason,
      sessionKey: actor.sessionKey,
      operatorDeviceTurn: {
        sessionKey: actor.sessionKey,
        ...(turn.runId ? { runId: turn.runId } : {}),
        origin: turn.origin,
        // A harness may ask for a key it needs: the inside rule refuses its session everything else (#208 second look,
        // item 18).
        harnessOwnAsk: true,
      },
    });
    if (!asked.ok) {
      throw new McpToolError("unavailable", asked.message);
    }
    return {
      text: `${asked.message} It asks to add ${checked.name} to your own servers.`,
      structured: {
        status: "pending_operator_approval",
        name: checked.name,
        requestId: asked.requestId,
        ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
      },
    };
  },
});
