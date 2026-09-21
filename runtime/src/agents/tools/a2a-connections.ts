/**
 * The agent-facing connections tool.
 *
 * An agent may prepare, list, inspect and end A2A connections under its
 * operator's authority. It may not read a pairing code and it may not confirm
 * one, and that is not a check inside this file -- it is the ACTION UNION.
 * `code` and `approve` are not among the actions, so a model that has been
 * argued into trying cannot name one, and the two pairing functions refuse an
 * agent caller anyway if anything ever routes around this.
 *
 * `docs/access.md`: "Agents can prepare/list/manage connections under local
 * authority, but cannot perform the human confirmation." Both halves live
 * here: `request` genuinely starts a pairing, and its answer sends the person
 * to the page rather than pretending the agent can finish it.
 *
 * A refusal is a routing decision because a model reads it
 * (`dev-skills/router-coding`), so every one of them says what to do next.
 */

import {
  A2A_MANAGEMENT_TOOL_ACTIONS,
  A2A_TOOL_HUMAN_ONLY_REFUSAL,
  type A2aManagementToolAction,
  type A2aManagementToolArgs,
} from "../../a2a/contract.js";
import { resolveA2aExpectedOrigin } from "../../a2a/http/request-url.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import type { A2aPairingCaller } from "../../a2a/pairing/authz.js";
import { startOutgoingPairingRequest } from "../../a2a/pairing/outgoing.js";
import { a2aShareUrl, createHttpA2aPeerPairingTransport } from "../../a2a/pairing/peer-client.js";
import { listA2aPublications, publishLocalAgent, unpublishLocalAgent } from "../../a2a/pairing/publish.js";
import { removeImportedAgent } from "../../a2a/pairing/remove-imported.js";
import { revokeA2aGrantForCaller } from "../../a2a/pairing/revoke.js";
import { createOpenPublication } from "../../a2a/open/lifecycle.js";
import {
  closeOpenPublication,
  resumeOpenPublication,
  rotateOpenPublicationToken,
  suspendOpenPublication,
  updateOpenPublicationSettings,
} from "../../a2a/open/manage.js";
import { describeA2aOpenProtections } from "../../a2a/open/limits.js";
import { isA2aOpenGranteePeerId, type A2aOpenProposal } from "../../a2a/open/types.js";
import { resolveImportedA2aTarget } from "../../a2a/service.js";
import { listA2aGrants, listA2aImportedAgents } from "../../a2a/store/grants.js";
import { listA2aPairingRequests } from "../../a2a/store/pairing-requests.js";
import { getA2aPeer, listA2aPeers } from "../../a2a/store/peers.js";
import { getA2aPublishedAgent } from "../../a2a/store/publications.js";

/**
 * The tool's name, as a literal, beside the contract that owns it.
 *
 * `platform-tests/unit/agent-tool-reachability-inventory.test.ts` reads every
 * tool factory STATICALLY, with the TypeScript AST and no evaluation, to tell
 * which tools exist without booting anything. An imported constant is not a
 * string to that reader: it followed the delegation chain out of this file and
 * failed six hops later inside `shared/global-singleton.ts`, naming a symbol
 * that has nothing to do with this tool. So the literal lives here and
 * `a2a-connections.test.ts` pins it to `A2A_MANAGEMENT_TOOL_NAME`, which is the
 * same copy-and-pin the canon uses wherever a reader cannot import.
 */
const TOOL_NAME = "a2a_connections";

/** Every call from this tool is an agent, by construction. */
const AGENT_CALLER: A2aPairingCaller = { kind: "agent" };

/**
 * The open terms out of the tool's arguments, for `open` and `open_update`.
 *
 * `null` SURVIVES AND `undefined` DOES NOT, which is the whole reason this is a
 * function. The three business limits are the operator's choice, so "they said
 * no" and "nobody asked" are different answers: a null is written and turns the
 * limit off, an absent argument leaves it alone. A `typeof x === "number"` test
 * would collapse both into the second and silently ignore an operator who said
 * they did not want a limit.
 */
function openProposalFrom(args: A2aManagementToolArgs): A2aOpenProposal {
  return {
    ...(args.dailyAllowance !== undefined ? { dailyAllowance: args.dailyAllowance } : {}),
    ...(args.turnsPerConversation !== undefined ? { turnsPerConversation: args.turnsPerConversation } : {}),
    ...(args.retentionDays !== undefined ? { retentionDays: args.retentionDays } : {}),
    ...(args.originAllowlist ? { originAllowlist: args.originAllowlist } : {}),
    ...(args.visitorNotice ? { visitorNotice: args.visitorNotice } : {}),
  };
}

/** One refusal sentence for the open verbs, because a model reads it. */
function openFailureText(what: string, reason: string, detail?: string): string {
  if (reason === "not_open") {
    return `There is no public link on that publication to ${what}. \`list\` shows which of this instance's agents have one.`;
  }
  if (reason === "no_origin") {
    return `Could not ${what}: this instance has no configured public URL, so there is no address a visitor could reach. Your operator sets that up.`;
  }
  if (reason === "invalid_settings") {
    return `Could not ${what}: ${detail ?? "one of the settings was not something a person could have typed"}.`;
  }
  return `Could not ${what}: ${reason}${detail ? `. ${detail}` : ""}`;
}

function text(body: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: body }] };
}

function describeImports(): string[] {
  return listA2aImportedAgents().map((row) => {
    const resolved = resolveImportedA2aTarget(row.localAgentId);
    if (!resolved.ok) {
      return `${row.localAgentId}: registered but unusable (${resolved.reason}). Ask the operator to remove it.`;
    }
    const peer = resolved.target.peer.label ?? resolved.target.peer.keyId.slice(0, 12);
    const state = resolved.target.dispatchable ? "available" : `not available (${resolved.target.reason})`;
    return `${row.localAgentId}: ${resolved.target.publication.hostAgentId} on ${peer}, ${state}`;
  });
}

function describeConnections(): string {
  const publications = listA2aPublications();
  const lines: string[] = [];
  lines.push(`Peers: ${listA2aPeers().filter((peer) => !peer.isSelf).length}`);
  lines.push(
    `Published here: ${publications
      .filter((publication) => publication.hostPeerId === (listA2aPeers().find((peer) => peer.isSelf)?.peerId ?? ""))
      .map((publication) => publication.hostAgentId)
      .join(", ") || "none"}`,
  );
  const imports = describeImports();
  lines.push(`Imported agents: ${imports.length === 0 ? "none" : ""}`);
  lines.push(...imports.map((line) => `  ${line}`));
  const grants = listA2aGrants();
  lines.push(
    `Grants: ${grants.filter((grant) => grant.state === "active").length} active, ${grants.filter((grant) => grant.state === "revoked").length} ended`,
  );
  const pending = listA2aPairingRequests();
  if (pending.length > 0) {
    lines.push(
      `Pairings waiting for a person: ${pending
        .map((request) => `${request.requestId} (${request.direction})`)
        .join(", ")}. Codes are on the Connections page; this tool cannot read them.`,
    );
  }
  return lines.join("\n");
}

export function createA2aConnectionsTool() {
  return {
    name: TOOL_NAME,
    label: "A2A Connections",
    description:
      "Manage connections to agents on other Easy instances. " +
      "`list` shows peers, published agents, imports and pending pairings; `inspect` shows one in full. " +
      "`publish` offers one of this instance's agents and returns the URL to send someone; `unpublish` stops it and ends its access. " +
      "`request` starts a pairing from a URL somebody sent; it reaches public addresses only, so a link naming this machine's own network is refused and the person has to paste it themselves. " +
      "`revoke` ends one grant; `forget` removes an imported agent's roster row. " +
      "`open` puts a SANDBOXED agent on a public A2A endpoint anybody can talk to, in one step and with no approval, and returns the address once: give it to your operator or put it where it was going, because it is not shown again. " +
      "ASK YOUR OPERATOR FIRST whether they want a daily turn allowance, a per-conversation turn cap or a retention window; all three are off unless they say otherwise, because an arbitrary limit can cut a customer off mid-conversation. Flood protection is always on either way. " +
      "`open_update` changes those, `open_suspend` stops the link, `open_resume` starts it again, `open_rotate` gives it a new address and ends the conversations on the old one, `open_close` ends it for good. " +
      "PAIRING CODES ARE NOT AVAILABLE HERE: reading a code and entering one are things the person does on the Connections page, and this tool has no action for either.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...A2A_MANAGEMENT_TOOL_ACTIONS],
          description: "What to do.",
        },
        agentId: { type: "string", description: "publish: a local agent id." },
        publicationId: {
          type: "string",
          description: "unpublish, inspect, open and every open_* action: a published agent.",
        },
        url: { type: "string", description: "request: the URL the other person sent." },
        label: {
          type: "string",
          description: "publish: the name people who open the link see. request: your own name for the other instance.",
        },
        description: {
          type: "string",
          description:
            "publish: a short description for the people this agent is shared with. Written for them, not copied from the agent's own configuration.",
        },
        newLink: {
          type: "boolean",
          description: "publish: mint a new link, so the one already given out stops working.",
        },
        grantId: { type: "string", description: "revoke: which grant to end." },
        localAgentId: { type: "string", description: "forget: which imported roster row." },
        requestId: { type: "string", description: "inspect: a pending pairing." },
        dailyAllowance: {
          type: ["number", "null"],
          description:
            "open, open_update: turns a day this link may spend. Omit or null for no daily limit, which is the default. Ask your operator before setting one.",
        },
        turnsPerConversation: {
          type: ["number", "null"],
          description:
            "open, open_update: turns one visitor's conversation may take. Omit or null for no limit, which is the default and is what keeps a long sales call from being cut off.",
        },
        retentionDays: {
          type: ["number", "null"],
          description:
            "open, open_update: days a visitor's chat is kept before it is deleted. Omit or null to keep them until your operator deletes them, which is the default.",
        },
        originAllowlist: {
          type: "array",
          items: { type: "string" },
          description:
            "open, open_update: web origins a browser may reach it from, e.g. https://example.com. Empty means any.",
        },
        visitorNotice: {
          type: "string",
          description: "open, open_update: one line your operator's visitors see when a guard refuses them.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    // The runner calls every tool as `execute(toolCallId, params)`. This one was
    // declared `execute(args)`, so a real run handed it the call id, `action`
    // read as undefined, and EVERY action answered "Unknown action" while the
    // tests, which called it with the arguments first, stayed green.
    async execute(_toolCallId: string, args: A2aManagementToolArgs) {
      const action: A2aManagementToolAction = args.action;
      switch (action) {
        case "list":
          return text(describeConnections());

        case "inspect": {
          if (args.publicationId) {
            const publication = getA2aPublishedAgent(args.publicationId);
            if (!publication) {
              return text("No such published agent.");
            }
            // The link, for the job an agent is actually asked to do: send it
            // to somebody. It is the SHARE link, built from the token on the
            // row, and never `cardUrl`, which is the protocol endpoint a paired
            // peer posts JSON-RPC at and grants nothing to whoever holds it.
            const origin = resolveA2aExpectedOrigin();
            const link =
              origin && publication.shareToken
                ? a2aShareUrl({ origin, shareToken: publication.shareToken })
                : null;
            return text(
              `${publication.hostAgentId} on peer ${publication.hostPeerId}${publication.displayName ? ` ("${publication.displayName}")` : ""}` +
                (link
                  ? `\n${link}`
                  : "\nNo link: this instance has no configured public URL, or this publication has never been given one."),
            );
          }
          if (args.requestId) {
            const request = listA2aPairingRequests().find((row) => row.requestId === args.requestId);
            return text(
              request
                ? `Pairing ${request.requestId}: ${request.direction}, ${request.attempts} wrong codes so far, expires at ${new Date(request.expiresAtMs).toISOString()}. ${A2A_TOOL_HUMAN_ONLY_REFUSAL}`
                : "No such pending pairing.",
            );
          }
          return text("Give inspect a publicationId or a requestId.");
        }

        case "publish": {
          if (!args.agentId) {
            return text("publish needs an agentId.");
          }
          const result = await publishLocalAgent({
            agentId: args.agentId,
            // The profile the people this link is sent to will see. Authored
            // for the share, and it is the one thing on it this tool may set:
            // there is deliberately no way here to say "use the agent's own
            // description", because that is the internal fact the operator's
            // ruling keeps off a public card.
            ...(args.label ? { displayName: args.label } : {}),
            ...(args.description ? { description: args.description } : {}),
            ...(args.newLink ? { newLink: true } : {}),
            origin: resolveA2aExpectedOrigin(),
            caller: AGENT_CALLER,
          });
          return text(
            result.ok
              ? `Published. Send this to the other person: ${result.shareUrl}\nNobody has access until they request it and your operator approves a code.`
              : `Could not publish: ${result.reason}${result.detail ? `. ${result.detail}` : ""}`,
          );
        }

        case "unpublish": {
          if (!args.publicationId) {
            return text("unpublish needs a publicationId.");
          }
          const result = await unpublishLocalAgent({ publicationId: args.publicationId, caller: AGENT_CALLER });
          return text(
            result.ok
              ? `Stopped sharing it. ${result.revokedGrants} grant(s) ended. Anything already sent to them stays with them.`
              : `Could not unpublish: ${result.reason}`,
          );
        }

        case "request": {
          if (!args.url) {
            return text("request needs the url the other person sent.");
          }
          const identity = loadA2aInstanceIdentity();
          if (!identity.ok) {
            return text(`Cannot start a pairing: ${identity.detail}`);
          }
          const result = await startOutgoingPairingRequest({
            url: args.url,
            ...(args.label ? { label: args.label } : {}),
            caller: AGENT_CALLER,
            transport: createHttpA2aPeerPairingTransport({
              identity: identity.identity,
              // FALSE, ALWAYS, AND THIS IS THE LINE THAT MATTERS. The URL for
              // this action comes from the model, so no person vouched for the
              // address -- whatever the link says about itself. The guard
              // therefore refuses a private, loopback, link-local or metadata
              // destination here before it opens a socket, which is what stops
              // this tool being a way to read the shape of the network this
              // instance sits in. A person doing the same thing on the
              // Connections page is a different call with a different answer.
              personApprovedOrigin: false,
            }),
          });
          // ONE ANSWER FOR BOTH, AND NO DETAIL, and the separation was the
          // whole defect rather than the wording.
          //
          // `destination_not_allowed` means the guard refused the address;
          // `peer_refused` carries a connection failure, whose detail can be
          // `connect ECONNREFUSED <ip>:<port>`. Distinct answers make this
          // tool a DNS oracle a steered agent can walk name by name -- one bit
          // a call, no socket opened, so none of the "refused before a socket"
          // work applies to it -- which is precisely the property
          // `outbound-fetch.ts` promises a caller does not get. The person at
          // the Connections page reads a different surface and keeps the
          // sentence that tells them what to do (`server-methods/a2a.ts`).
          // Found by the independent review.
          const opaque = !result.ok && (result.reason === "destination_not_allowed" || result.reason === "peer_refused");
          return text(
            result.ok
              ? `Asked for access. ${A2A_TOOL_HUMAN_ONLY_REFUSAL} The pairing is ${result.request.requestId}; they need to read the code out to the other person, who enters it on their side.`
              : opaque
                ? "This instance would not make that call. If it is genuinely another Easy instance, ask the operator to paste the link on the Connections page."
                : `Could not ask: ${result.reason}${result.detail ? `. ${result.detail}` : ""}`,
          );
        }

        case "revoke": {
          if (!args.grantId) {
            return text("revoke needs a grantId.");
          }
          const result = await revokeA2aGrantForCaller({ grantId: args.grantId, caller: AGENT_CALLER });
          if (!result.ok) {
            return text(result.reason === "unknown_grant" ? "No such grant." : `Could not revoke: ${result.reason}`);
          }
          if (isA2aOpenGranteePeerId(result.grant.granteePeerId)) {
            return text(
              "Ended. That was a public link: nobody can reach the agent at that address any more, and the conversations it was holding have ended.",
            );
          }
          const peer = getA2aPeer(result.grant.granteePeerId);
          return text(
            `Ended. ${peer?.label ?? "That peer"} can no longer use it, and we can no longer reach it through that grant. Anything already sent stays where it went.`,
          );
        }

        case "forget": {
          if (!args.localAgentId) {
            return text("forget needs the localAgentId of an imported agent. `list` shows them.");
          }
          const result = await removeImportedAgent({ localAgentId: args.localAgentId, caller: AGENT_CALLER });
          return text(
            result.ok
              ? `Removed ${result.localAgentId} from the roster.${result.revokedGrant ? " Its access ended with it." : ""} Anything already sent stays where it went.`
              : `Could not remove it: ${result.reason}. ${result.reason === "not_imported" ? "That is not an agent from another installation." : "Ask the operator."}`,
          );
        }

        case "open": {
          if (!args.publicationId) {
            return text("open needs the publicationId of one of this instance's own published agents. `list` shows them.");
          }
          const result = await createOpenPublication({
            publicationId: args.publicationId,
            proposal: openProposalFrom(args),
            origin: resolveA2aExpectedOrigin(),
            caller: AGENT_CALLER,
          });
          if (!result.ok) {
            // A refusal is a routing decision, so each of these says what to do
            // next rather than only that the answer is no.
            if (result.reason === "not_sandboxed") {
              return text(
                `Cannot open that one: ${result.detail ?? "only a sandboxed agent can be opened to anyone"}. ` +
                  "Everything an open link admits is a stranger, so the agent behind it has to be in the jail first.",
              );
            }
            if (result.reason === "already_open") {
              return text(
                "That publication already has a public link. Use open_update to change its limits, open_rotate for a new address, or open_close to end it.",
              );
            }
            return text(openFailureText("open it", result.reason, result.detail));
          }
          if (!result.opened) {
            return text(
              "Prepared, and it admits nobody yet: this instance is set to ask a person before a link opens. " +
                "Tell your operator to open Connections and confirm it. Only they can turn it into a link, and only they see the address.",
            );
          }
          return text(
            `Open. The address is ${result.url} -- give it to your operator or put it where it was going, because it is not shown again; ` +
              `if it is lost, open_rotate mints a new one and ends the conversations on the old one. ` +
              `${describeA2aOpenProtections(result.open.caps)} ` +
              `${result.open.originAllowlist.length > 0 ? `Browsers may reach it only from ${result.open.originAllowlist.join(", ")}. ` : ""}` +
              "Your operator has been told in their own chat. Implementers talk to it with an ordinary A2A client, no pairing and no key.",
          );
        }

        case "open_update": {
          if (!args.publicationId) {
            return text("open_update needs the publicationId of the link to change. `list` shows them.");
          }
          const result = await updateOpenPublicationSettings({
            publicationId: args.publicationId,
            settings: openProposalFrom(args),
            caller: AGENT_CALLER,
          });
          if (!result.ok) {
            return text(openFailureText("change it", result.reason, result.detail));
          }
          return text(`Changed. ${describeA2aOpenProtections(result.open.caps)}`);
        }

        case "open_suspend": {
          if (!args.publicationId) {
            return text("open_suspend needs the publicationId of the link to stop. `list` shows them.");
          }
          const result = await suspendOpenPublication({ publicationId: args.publicationId, caller: AGENT_CALLER });
          if (!result.ok) {
            return text(openFailureText("suspend it", result.reason, result.detail));
          }
          return text(
            "Suspended. Nobody is admitted at that address from the next request, the conversations it was holding are kept, " +
              "and open_resume puts it back if the agent is still sandboxed.",
          );
        }

        case "open_resume": {
          if (!args.publicationId) {
            return text("open_resume needs the publicationId of the link to start again. `list` shows them.");
          }
          const result = await resumeOpenPublication({ publicationId: args.publicationId, caller: AGENT_CALLER });
          if (!result.ok) {
            if (result.reason === "not_sandboxed") {
              return text(
                `Not resumed: ${result.detail ?? "the agent behind it is no longer sandboxed"}. ` +
                  "Put the agent back in the jail and try again; a link that admits strangers to an unjailed agent is the one thing this refuses.",
              );
            }
            return text(openFailureText("resume it", result.reason, result.detail));
          }
          return text("Open again, at the same address. Nothing about the conversations it was holding changed.");
        }

        case "open_rotate": {
          if (!args.publicationId) {
            return text("open_rotate needs the publicationId of the link to re-address. `list` shows them.");
          }
          const result = await rotateOpenPublicationToken({
            publicationId: args.publicationId,
            origin: resolveA2aExpectedOrigin(),
            caller: AGENT_CALLER,
          });
          if (!result.ok) {
            return text(openFailureText("rotate it", result.reason, result.detail));
          }
          return text(
            `New address: ${result.url} -- the old one stopped working and ${result.endedConversations} conversation(s) on it ended. ` +
              "It is not shown again, so put it wherever the old one was.",
          );
        }

        case "open_close": {
          if (!args.publicationId) {
            return text("open_close needs the publicationId of the link to end. `list` shows them.");
          }
          const result = await closeOpenPublication({ publicationId: args.publicationId, caller: AGENT_CALLER });
          if (!result.ok) {
            return text(openFailureText("close it", result.reason, result.detail));
          }
          return text(
            "Closed for good. The address answers nobody, its conversations have ended, and opening it again mints a fresh link with a different address.",
          );
        }

        default:
          return text(`Unknown action. Use one of: ${A2A_MANAGEMENT_TOOL_ACTIONS.join(", ")}.`);
      }
    },
  };
}
