import type { McpScope } from "../../canon/api-key-scopes.js";
import { VERSION } from "../../version.js";
import { toolsForScopes } from "../caller.js";
import { HARNESS_SKILL_FALLBACK, HARNESS_SKILL_LOCATIONS, readHarnessSkill } from "../harness-skill.js";
import { defineMcpTool, MCP_ANY_SCOPE, type McpToolDefinition } from "../tool-definition.js";

/**
 * `setup`: the harness sets itself up (operator, 2026-09-23: "lets have the
 * harness side fully automated by the harness itself"). One call says who the
 * harness is to Player One and what its key lets it do, names the instance, and
 * hands over the Player One skill with where to save it. The harness writes the
 * file; the server writes nothing on the client.
 *
 * Open to every key whatever its scopes, because it only describes the
 * caller, and it calls no gateway method, so it widens no allowlist. The same
 * call serves an update: a harness whose saved copy is older replaces it.
 * Nothing is gated on the version.
 *
 * Owned by lane 6 (private-repo/1p/plans/easy-mcp/details/build-log.md).
 */

/** The one place the tool's name is written; the instructions and the page's prompt name it from here. */
export const MCP_SETUP_TOOL_NAME = "setup";

/**
 * What each scope lets the harness do, in the harness's own terms, and the
 * label the operator ticks for it on the API keys page. `mcp.owner` is said
 * separately, because it changes how the harness's messages are treated
 * rather than adding tools. `mcp.model` is a capability of `chat_send`, so it
 * is listed here, though it opens no tool of its own.
 */
const SCOPE_CAPABILITIES: ReadonlyArray<{ scope: Exclude<McpScope, "mcp.owner">; label: string; can: string }> = [
  {
    scope: "mcp.read",
    label: "Read",
    can: "Read Player One's agents, its chats and the decisions waiting for the operator, and read your inbox.",
  },
  { scope: "mcp.chat", label: "Chat", can: "Start chats with agents and add messages to chats." },
  { scope: "mcp.decide", label: "Decide", can: "Answer the decisions waiting for the operator." },
  { scope: "mcp.notify", label: "Notify", can: "Send the operator a notification." },
  { scope: "mcp.memory", label: "Memory", can: "Search and read what Player One knows." },
  {
    scope: "mcp.model",
    label: "Change a chat's model",
    can: "Set the model of a chat you started or were given, by sending a message that is only `/model provider/model`.",
  },
];

const WHERE_TO_WIDEN = "The operator can change what this key may do on Admin > API keys > MCP.";

function ownerLine(scopes: readonly McpScope[]): { can?: string; cannot?: string } {
  if (!scopes.includes("mcp.chat")) {
    return {};
  }
  return scopes.includes("mcp.owner")
    ? {
        can: "Your chat messages carry the operator's authority: an agent may use owner-only tools, such as scheduled jobs, when you ask.",
      }
    : {
        cannot:
          "Your chat messages never carry the operator's authority, so agents keep owner-only tools out of your reach.",
      };
}

/**
 * The tool, given the whole tool list to name the caller's tools from. The
 * list is passed in rather than imported, because it gathers this file.
 */
export function createSetupTool(allTools: () => readonly McpToolDefinition[]): McpToolDefinition {
  return defineMcpTool({
    name: MCP_SETUP_TOOL_NAME,
    description:
      "Set yourself up for this Player One instance: who you are here, what your key lets you do, the instance's address and version, and the Player One skill with its version and where to save it. Call it the first time you connect, and again when the server instructions name a newer skill version than the one you saved.",
    scope: MCP_ANY_SCOPE,
    methods: [],
    inputSchema: {},
    async run(ctx) {
      const { caller, connection } = ctx;
      const skill = readHarnessSkill();
      const contact = connection ? await connection.contactHandle() : null;
      const tools = toolsForScopes(allTools(), caller.scopes).map((tool) => tool.name);
      const origin = connection?.origin ?? null;
      const owner = caller.scopes.includes("mcp.owner");

      const can: string[] = [];
      const cannot: string[] = [];
      for (const capability of SCOPE_CAPABILITIES) {
        if (caller.scopes.includes(capability.scope)) {
          can.push(capability.can);
        } else {
          cannot.push(`${capability.can} (needs ${capability.label})`);
        }
      }
      const ownerSays = ownerLine(caller.scopes);
      if (ownerSays.can) {
        can.push(ownerSays.can);
      }
      if (ownerSays.cannot) {
        cannot.push(ownerSays.cannot);
      }

      const instance = {
        url: origin,
        mcpUrl: origin ? `${origin}/mcp` : null,
        playerOneVersion: VERSION,
      };

      const lines = [
        `You are "${caller.displayName}"${contact ? `, contact ${contact},` : ""} on this Player One instance. What you say is shown as yours, never as the operator's.`,
        origin
          ? `Instance: ${origin} (MCP at ${origin}/mcp), Player One ${VERSION}.`
          : `Instance: Player One ${VERSION}, at the address you connected to.`,
        "",
        "You may:",
        ...can.map((line) => `- ${line}`),
        ...(cannot.length > 0 ? ["", "You may not:", ...cannot.map((line) => `- ${line}`), WHERE_TO_WIDEN] : []),
        "",
        `Your tools: ${tools.join(", ")}.`,
        "",
        `The Player One skill is version ${skill.version} (sha-256 ${skill.sha256}). Save the text below, unchanged, as SKILL.md where your harness keeps skills, unless you already have this version:`,
        ...HARNESS_SKILL_LOCATIONS.map(
          (location) => `- ${location.harness}: ${location.user} (every project) or ${location.project} (this project)`,
        ),
        HARNESS_SKILL_FALLBACK,
        "Then tell the user, in a line or two, what you can do here.",
        "",
        "----- SKILL.md -----",
        skill.text,
      ];

      return {
        text: lines.join("\n"),
        structured: {
          you: { name: caller.displayName, contact, scopes: [...caller.scopes], owner },
          can,
          cannot,
          tools,
          instance,
          skill: {
            name: skill.name,
            version: skill.version,
            sha256: skill.sha256,
            saveTo: HARNESS_SKILL_LOCATIONS.map((location) => ({ ...location })),
            otherwise: HARNESS_SKILL_FALLBACK,
            text: skill.text,
          },
        },
      };
    },
  });
}
