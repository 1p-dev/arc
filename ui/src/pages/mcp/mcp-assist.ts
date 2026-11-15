import { defineAssist } from "@/site-assist/schema";

/** What the MCP page tells its assistant: the page and its five tabs. */
export const MCP_ASSIST_DEF = defineAssist({
  id: "admin-mcp",
  title: "MCP",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain each tab, what the prompts do, what a harness may do, what reissuing a key means and what a signed connection is. Keys are created, pasted and reissued, and signed connections added, changed and removed, by the operator on this page; no agent tool does any of it, and the assistant never sees a key.",
  },
  summary:
    "Admin > Communications > MCP, in five tabs, each its own address, under one header with Manage keys (to API keys > MCP). " +
    "The first four are a coding harness such as Claude Code, Codex, Cursor or VS Code reaching this installation over MCP. " +
    "Access (/admin/mcp): the Server address (this installation's address followed by /mcp) with Copy, and the Key: a " +
    "dropdown to create a new key (a name, what it may do as toggles, Read, Chat, Decide, Notify and Memory on and Change a " +
    "chat's model and Owner off, and an expiry) or choose an existing MCP key and either paste the key the operator saved " +
    "or reissue it. The key the page holds is shown masked with Show and Copy, stays while the operator moves between " +
    "tabs, and Set up a harness goes on to the next tab. Harnesses (/admin/mcp/harnesses): tabs for Claude Code (the " +
    "default), Codex, Cursor, VS Code and Other, each with Let the agent do it (one prompt to paste into the harness, which " +
    "adds Player One's server to its own settings, says what the operator must do for it to load, calls the setup tool, " +
    "saves the Player One skill and says what it can do) and Do it myself (the command or config, then a short setup " +
    "prompt); every prompt, line and the skill text copies in full when clicked anywhere on it (Click to copy on hover, " +
    "Copied! where clicked, Enter or Space from the keyboard, nothing copied when part of it is selected by dragging), " +
    "and each keeps its Copy button. The key chosen on Access is the one used here: with none chosen a notice says <your " +
    "key> and Choose a key goes back to Access, and with an existing key chosen whose secret the page does not hold the " +
    "notice names it, says its secret was shown only when it was made, and offers Paste the key and Make a new key. " +
    "Under them, The Player One " +
    "skill (Download SKILL.md, where each harness keeps it, and the text with Copy) and Clients that run only local servers " +
    "(the mcp-remote config for a client such as Claude Desktop). Watch (/admin/mcp/watch): the optional line to paste " +
    "when the harness should watch its Player One inbox. Permissions (/admin/mcp/permissions): What a harness can do, the " +
    "tools each permission opens, Change a chat's model and Owner. " +
    "Signed connections (/admin/mcp/signed-connections) is the other way round: the services this installation signs " +
    "requests to, each a row with a state tag (Signing, Off, or Not signing while the identity cannot be read), its origin, " +
    "signed paths and MCP server, an on switch, Edit (which opens the row in place as a form) and Remove (which asks " +
    "first); Add connection opens the same form at the top of the list, with a Meme button that fills it in; then this " +
    "installation's key ID and public key with copy buttons, to give a service such as Meme so it can link the " +
    "installation to the operator's account.",
  context:
    "Player One keeps only a fingerprint of each key, so an existing key's secret can never be shown again. Pasting it " +
    "keeps it in the page's memory only. Reissuing gives the same key (same id, contact, permissions and history) a " +
    "new secret and stops the old one at once, everywhere it is used. The held key is filled into every prompt and " +
    "command, shown masked until Show is pressed, and forgotten when the operator leaves the page. With no key held, " +
    "everything says <your key>. Owner is off by default: with it on, the harness's chat messages carry the " +
    "operator's authority, so agents may use owner-only tools for it. Player One never starts or pushes to a harness: the " +
    "operator starts it and pastes the Watch line, and it reads its inbox and answers in the same chat.",
  skills: ["ui-mcp"],
  panel: {
    title: "MCP",
    placeholder: "Ask about connecting a harness…",
  },
  prompts: [
    {
      id: "connect-a-harness",
      label: "Help me connect my harness",
      prompt: "Help me connect my coding harness to Player One: which key to use, what to paste where, and how to check it worked.",
    },
  ],
});
