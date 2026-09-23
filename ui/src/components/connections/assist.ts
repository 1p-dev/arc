import { CONNECTIONS_PAGE_LABEL, type ConnectionsTab } from "@/components/connections/tabs";
import { defineAssist } from "@/site-assist/schema";

/**
 * What the side-panel assistant is told about each tab of the Connections page.
 *
 * ONE PER TAB, because a tab shows one surface and the assistant should be
 * answering about the one the person is looking at. The depth is in the
 * `ui-agent-sharing` skill; these carry the paragraph the agent always gets and
 * the honest edge of its help.
 *
 * THE EDGE IS THE SAME ON EVERY TAB and is the point of pairing: ENTERING a
 * code is what admits another installation to an agent here, so it is the
 * owner's person who does it and no tool has an action for it (operator ruling,
 * 2026-09-21: an agent runs the rest, showing the code of a request this
 * installation made and finishing the import included). Each definition says
 * what that means for its own tab rather than repeating one paragraph on
 * each. People & agents has no code in it: its edge is the contacts tool's.
 *
 * Every tab greets, as the page did before it had tabs: Admin is one auto-open
 * area, so a panel the person closed stays closed as they move between these.
 */
const PANEL = { autoOpen: true, title: CONNECTIONS_PAGE_LABEL, placeholder: "Ask about sharing agents…" } as const;

/** Platform skills cannot go in `skills`, which takes `ui-` names only, so the one that holds the doing is named in prose. */
const DOING = "What you can do here with the a2a_connections tool is in the agent-sharing skill.";

const NO_CODES =
  "You cannot enter a pairing code on the operator's behalf, whatever they ask: say so and name the Requests tab. " +
  "You can show the code of a request this installation made, and finish it once the other person has entered it. " +
  DOING;

export const CONNECTIONS_ASSIST_DEFS = [
  defineAssist({
    id: "connections-shared-by-you",
    title: `${CONNECTIONS_PAGE_LABEL}: Shared by you`,
    coverage: {
      level: "partial",
      notes:
        "Publishing, a new link, stopping sharing and ending one installation's access can also be done with the " +
        "a2a_connections tool. Approving anybody takes a code a person enters on the Requests tab.",
    },
    summary:
      "The Shared by you tab of Agent Sharing: publish one of this installation's own agents with a short profile " +
      "and get a link to send, choose the project its new chats land in, mint a new link, stop sharing, and see or " +
      "end the access of each installation that was approved.",
    context: NO_CODES,
    skills: ["ui-agent-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "share-an-agent",
        label: "Share an agent with someone",
        prompt:
          "I want to share one of my agents with someone on another installation. Walk me through it: what they " +
          "will see, what I send them, and what I have to approve.",
      },
      {
        id: "who-has-access",
        label: "Who can use my agents?",
        prompt: "Who has access to my agents right now, and how do I end one person's access?",
      },
    ],
  }),
  defineAssist({
    id: "connections-requests",
    title: `${CONNECTIONS_PAGE_LABEL}: Requests`,
    coverage: {
      level: "info",
      notes:
        "Approving takes a code only a person can enter, and no tool turns a request down. Explain what the row " +
        "shows and wait for the operator.",
    },
    summary:
      "The Requests tab of Agent Sharing: people who opened a link and asked to use one of this installation's " +
      "agents. Each row says who is asking, shows the card they saw, how long their code lasts and the tries left. " +
      "The operator pastes the code the other person sent them and approves, or turns the request down.",
    context: NO_CODES,
    skills: ["ui-agent-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "someone-asked",
        label: "Someone asked for access. What now?",
        prompt:
          "Somebody has asked to use one of my agents. How do I check it is really them, what is the code for, and " +
          "what happens if I turn them down?",
      },
    ],
  }),
  defineAssist({
    id: "connections-shared-with-you",
    title: `${CONNECTIONS_PAGE_LABEL}: Shared with you`,
    coverage: {
      level: "partial",
      notes:
        "Starting a request from a link, showing its code, finishing it once the other person has entered the code, " +
        "ending an approval and removing a shared agent can also be done with the a2a_connections tool. Entering a " +
        "code is never the tool's: the other person does that on their own installation.",
    },
    summary:
      "The Shared with you tab of Agent Sharing: paste a link somebody sent, see the card behind it before asking, " +
      "copy the code and send it to the other person, who pastes it in on their side; the agent then arrives by " +
      "itself. Also manage the agents that arrived: " +
      "view, refresh the card, remove, or end the access.",
    context: NO_CODES,
    skills: ["ui-agent-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "someone-sent-a-link",
        label: "Someone sent me a link",
        prompt:
          "Someone sent me a link to one of their agents. What happens when I paste it here, why is there a code to " +
          "send them, and where does the agent end up?",
      },
    ],
  }),
  defineAssist({
    id: "connections-public-links",
    title: `${CONNECTIONS_PAGE_LABEL}: Public links`,
    coverage: {
      level: "partial",
      notes:
        "Opening a link, changing its limits, suspending, resuming, a new address and closing can also be done " +
        "with the a2a_connections tool. The three limits are the operator's decision: ask, never choose for them.",
    },
    summary:
      "The Public links tab of Agent Sharing: open a sandboxed, already published agent to anyone with the address, " +
      "with three optional limits asked first; then suspend, resume, give it a new address, change the limits or " +
      "close it, and read how many conversations, turns and refusals it has had.",
    context: DOING,
    skills: ["ui-agent-sharing"],
    panel: PANEL,
    prompts: [
      {
        id: "make-an-agent-public",
        label: "Make an agent public",
        prompt:
          "I want anyone to be able to talk to one of my agents, for example from my website. What does the agent " +
          "need first, and what should I decide before I open it?",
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
      "The People & agents tab of Agent Sharing: everybody who has talked to this installation's agents from another " +
      "installation or a public link, filed as contacts in the Connections list. Filter by agent or person, by " +
      "connection and by verified, rename one in place, or open it on the Contacts page for tags, channels and " +
      "verifying. A tick means one of its channels is verified.",
    context:
      "These are contacts: the contacts-manage skill says how to look them up, rename, tag and verify them. " + DOING,
    skills: ["ui-agent-sharing"],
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
  publicLinks: "connections-public-links",
  people: "connections-people",
};

export function connectionsAssistDefinitionId(tab: ConnectionsTab): string {
  return DEFINITION_IDS[tab];
}
