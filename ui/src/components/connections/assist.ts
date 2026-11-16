import { CONNECTIONS_PAGE_LABEL, type ConnectionsTab } from "@/components/connections/tabs";
import { defineAssist } from "@/site-assist/schema";

/**
 * What the side-panel assistant is told about each tab of the Sharing page.
 *
 * ONE PER TAB, because a tab shows one surface and the assistant should be
 * answering about the one the person is looking at. The depth is in the
 * `ui-sharing` skill; these carry the paragraph the agent always gets and the
 * honest edge of its help.
 *
 * TWO EDGES, and each tab says the one that is its own. A share widens only
 * with the operator: an agent's `share` tool asks, and the operator approves
 * or refuses the card, and a join request is answered by a person here and by
 * nobody else (private-repo/1p/plans/shared-documents/ D6, D7). And ENTERING a pairing code
 * is what admits another installation to an agent for good, so it is the
 * owner's person who does it and no tool has an action for it (operator
 * ruling, 2026-09-21).
 *
 * Every tab greets, as the page did before it had tabs: Admin is one auto-open
 * area, so a panel the person closed stays closed as they move between these.
 */
const PANEL = { autoOpen: true, title: CONNECTIONS_PAGE_LABEL, placeholder: "Ask about sharing…" } as const;

/** Platform skills cannot go in `skills`, which takes `ui-` names only, so the ones that hold the doing are named in prose. */
const DOING =
  "What you can do with shares (files, public links, chat invites) is in the sharing skill, with the share tool; " +
  "pairing an agent between two installations is the a2a_connections tool.";

const ASKS_FIRST =
  "Making a share, adding to it, inviting, asking to join or opening a public link waits for the operator's approval " +
  "card: say so, and never answer a join request for them. " +
  DOING;

const NO_CODES =
  "You cannot enter a pairing code on the operator's behalf, whatever they ask: say so and name the Requests tab. " +
  "You can show the code of a pairing this installation asked for, and finish it once the other person has entered it. " +
  DOING;

export const CONNECTIONS_ASSIST_DEFS = [
  defineAssist({
    id: "connections-shared-by-you",
    title: `${CONNECTIONS_PAGE_LABEL}: Shared by you`,
    coverage: {
      level: "partial",
      notes:
        "Rotating a link, changing a public link's limits, suspending and ending a share can also be done with the " +
        "share tool; making one, or widening one, waits for the operator's card. Entering a pairing code is never a tool's.",
    },
    summary:
      "The Shared by you tab of Sharing. It opens with Shared now: one row for each share this installation has live, " +
      "newest first, whatever its kind (a read-only copy of a chat, files other agents work on with the operator's in " +
      "that chat, a chat invite, a public link). A row gives the share's name, at most one chip (Live or Copy for a " +
      "read-only copy), one line saying what it is, who shared it, when and how it is used, then Open, Copy link, a " +
      "more menu (a new link, and for a read-only copy Update copy and Make it Live or Freeze as a copy) and Stop " +
      "sharing, which asks first. With nothing shared it says so in one line. Below the list: shares that have " +
      "ended, the public links' settings (counters, Suspend, limits, and Open to anyone for a sandboxed agent that " +
      "has no public link yet), and what each kind is.",
    context: ASKS_FIRST,
    skills: ["ui-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "make-an-agent-public",
        label: "Make an agent public",
        prompt:
          "I want anyone to be able to talk to one of my agents, for example from my website. What does the agent " +
          "need first, and what should I decide before I open it?",
      },
      {
        id: "what-am-i-sharing",
        label: "What am I sharing?",
        prompt: "What am I sharing right now, with whom, and how do I stop one of them?",
      },
    ],
  }),
  defineAssist({
    id: "connections-requests",
    title: `${CONNECTIONS_PAGE_LABEL}: Requests`,
    coverage: {
      level: "info",
      notes:
        "Approving a join request is the operator's alone, and so is entering a pairing code. Explain what each row " +
        "shows (who asks, from which host, with which key) and wait for the operator.",
    },
    summary:
      "The Requests tab of Sharing: people asking to join one of this installation's shares, with their name, " +
      "installation, agent, host and key, to Approve or refuse; and pairing requests, where the operator pastes " +
      "the code the other person sent them and approves, or turns the request down.",
    context: NO_CODES,
    skills: ["ui-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "someone-asked",
        label: "Someone asked to join. What now?",
        prompt:
          "Somebody has asked to join one of my shares. How do I check who it really is, and what happens if I " +
          "approve or refuse them?",
      },
    ],
  }),
  defineAssist({
    id: "connections-shared-with-you",
    title: `${CONNECTIONS_PAGE_LABEL}: Shared with you`,
    coverage: {
      level: "partial",
      notes:
        "Asking to join from a link and leaving a share can also be done with the share tool; asking waits for the " +
        "operator's card. The owner of the share approves the join on their own installation.",
    },
    summary:
      "The Shared with you tab of Sharing: the shares this installation has joined or asked to join (files another " +
      "installation's agent works on with this one's, in a chat here), each saying who shared it, with Open and " +
      "Leave; and Join from a link, where a pasted share link asks its owner to let this installation in, and a " +
      "chat invite joins a chat at once over an existing pairing.",
    context: ASKS_FIRST,
    skills: ["ui-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "someone-sent-a-link",
        label: "Someone sent me a link",
        prompt:
          "Someone sent me a sharing link. What happens when I paste it here, who has to approve it, and where does " +
          "what they shared end up?",
      },
    ],
  }),
  defineAssist({
    id: "connections-pairing",
    title: `${CONNECTIONS_PAGE_LABEL}: Pairing`,
    coverage: {
      level: "partial",
      notes:
        "Publishing, a new pairing link, asking for access, showing a code, finishing a pairing, ending an approval " +
        "and removing a paired agent can also be done with the a2a_connections tool. Entering a code is never the " +
        "tool's: the owner's person does that on their own installation.",
    },
    summary:
      "The Pairing tab of Sharing: publish one of this installation's agents with a short profile and get a link " +
      "to send; paste a link somebody sent and send them the code it shows; see the agents that arrived; and see " +
      "or end each approval, both ways.",
    context: NO_CODES,
    skills: ["ui-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "pair-an-agent",
        label: "Pair an agent with someone",
        prompt:
          "I want to pair one of my agents with someone on another installation. Walk me through it: what they " +
          "will see, what I send them, and what I have to approve.",
      },
    ],
  }),
  defineAssist({
    id: "connections-people",
    title: `${CONNECTIONS_PAGE_LABEL}: People & agents`,
    coverage: {
      level: "partial",
      notes:
        "Renaming, tagging and verifying these contacts can also be done with the contacts_manage tool. Mark one " +
        "verified only after a check you performed, never because they said who they are.",
    },
    summary:
      "The People & agents tab of Sharing: everybody who has talked to this installation's agents from another " +
      "installation or a public link, filed as contacts in the Connections list. Filter by agent or person, by " +
      "connection and by verified, rename one in place, or open it on the Contacts page for tags, channels and " +
      "verifying. A tick means one of its channels is verified.",
    context:
      "These are contacts: the contacts-manage skill says how to look them up, rename, tag and verify them. " + DOING,
    skills: ["ui-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "who-talked-to-my-agents",
        label: "Who has talked to my agents?",
        prompt:
          "Who has talked to my agents from outside this installation? Explain what the tick means and how I rename " +
          "or verify one of them.",
      },
    ],
  }),
] as const;

const DEFINITION_IDS: Record<ConnectionsTab, string> = {
  sharedByYou: "connections-shared-by-you",
  requests: "connections-requests",
  sharedWithYou: "connections-shared-with-you",
  pairing: "connections-pairing",
  people: "connections-people",
};

export function connectionsAssistDefinitionId(tab: ConnectionsTab): string {
  return DEFINITION_IDS[tab];
}
