import { defineAssist } from "@/site-assist/schema";

/**
 * What the API keys page tells its assistant: the page on each tab, and each
 * dialog while it is open. Here rather than in the page so the page holds
 * only its data and its layout.
 */

export const API_KEYS_ASSIST_DEF = defineAssist({
  id: "admin-api-keys",
  title: "API keys: LLM endpoints",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain what a key is for, how expiry and revocation work, and what to do about a leaked one. Creating and revoking keys is an operator-only security action; no agent tool is wired for it.",
  },
  summary:
    "Admin > API keys, LLM endpoints tab: the keys external apps and scripts use to call this installation's models. " +
    "Under the tabs (LLM endpoints and MCP) the header has the page's filter, Search API keys..., which narrows every " +
    "list on the tab by name, the start of the key, pool name, allowed models or what it may do. The section 'LLM endpoint keys' (with its " +
    "count) has New API key at its right; each row shows the key's name with Expired, Blocked: pool deleted or Chat off in pool beside it when " +
    "attention is needed, then its bound account pool and allowed models (hidden when unbound on single-pool installs), its safe prefix, what it may do (Calls models, Reads chat history or Phone line), when " +
    "it was made, when it expires, how many requests it has made and when it was last used, and at the right what " +
    "it has spent over the last 30 days, Settings (for live plain model keys) and Revoke. Revoked keys are kept but hidden: Show revoked, the list's last row, says how many there are and opens them, and the count leaves them out. The full key is shown exactly once, " +
    "at creation. Revoking one cuts off every app using it immediately. Below, only while there is one to list, " +
    "'Seat keys made by agents' lists the keys an older version let agents make for a seat on another machine, each " +
    "with its machine, holder and why it ended. Agents no longer make them and none of them works: each is ended " +
    "and leaves the list a day later. There is no switch for them any more. A line at the foot links LLM Endpoints " +
    "and Usage › API calls.",
  context:
    "Requests and Spend deliberately count different things, and operators do ask why they disagree. Requests " +
    "counts every time the key was accepted, including listing the available models and calls a provider then " +
    "refused; Spend counts only calls that reached a model and cost money. A key can therefore show many " +
    "requests and no spend, which usually means an app is connecting but its calls are failing. The per-model " +
    "and per-day breakdown of the same spend is on Admin > Usage.",
  skills: ["ui-endpoints"],
  panel: {
    autoOpen: true,
    title: "API keys",
    placeholder: "Ask about API keys…",
  },
  prompts: [
    {
      id: "explain-api-keys",
      label: "Explain API keys",
      prompt:
        "Explain how API keys work here: what one lets an app do, how expiry and revocation work, and what I should do if one leaks.",
    },
  ],
});

export const HARNESS_KEYS_ASSIST_DEF = defineAssist({
  id: "admin-api-keys-mcp",
  title: "API keys: MCP",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain what a harness key allows, what Owner means, what reissuing does, and what to do about a lost one. Creating, reissuing and revoking keys are operator-only security actions; no agent tool is wired for them.",
  },
  summary:
    "Admin > API keys, MCP tab: the section 'Harness access (MCP)', the keys a coding harness such as Claude Code, " +
    "Codex or Cursor uses to connect to Arc, with New harness key at its right and the page's filter in the " +
    "header. Each row shows the key's name with Expired beside it when it no longer works, then its safe " +
    "prefix, what the harness may do (Read, Chat, Decide, Notify, Memory, Change a chat's model, and Owner when it " +
    "is on), when it was made and expires, when it was last used or never used, and Revoke. Revoked keys are kept but hidden: Show revoked, the list's last row, says how many there are and opens them. Each harness appears " +
    "in Contacts as an agent of its own. New harness key opens the same key picker as the MCP page: create a key, " +
    "or choose an existing one and paste the key the operator saved or reissue it. Once the dialog holds a key it " +
    "shows it masked with Show and Copy, and how to connect a harness with it filled in. How to connect a harness, " +
    "and what it can do, is on Admin > Communications > MCP.",
  skills: ["ui-endpoints"],
  panel: {
    autoOpen: true,
    title: "API keys",
    placeholder: "Ask about harness keys…",
  },
  prompts: [
    {
      id: "explain-harness-keys",
      label: "Explain harness keys",
      prompt:
        "Explain harness keys here: what each permission lets a coding harness do, what Owner means, and what I should do if a laptop with one is lost.",
    },
  ],
});

export const KEY_CREATE_ASSIST_DEF = defineAssist({
  id: "api-keys-create",
  title: "Create API key",
  coverage: {
    level: "info",
    notes: "Creating the key and setting its pool, allowed models, and Owner switch are operator-only security actions in this dialog.",
  },
  summary:
    "This dialog creates an access key for an external app calling models through the LLM endpoints. Give it a " +
    "recognisable name, the shortest useful expiry, an optional account pool (default behaviour uses the installation's default routing) " +
    "and an optional list of allowed models (requests for any other model are refused). Owner is off by default; turning it on lets calls with this " +
    "key count as the operator's own, including accounts kept off for other people. The full key is shown once after creation.",
  skills: ["ui-endpoints"],
});

export const KEY_SETTINGS_ASSIST_DEF = defineAssist({
  id: "api-keys-settings",
  title: "API key settings",
  coverage: {
    level: "info",
    notes: "Changing a key's account pool, allowed models, and Owner switch are operator-only security actions in this dialog.",
  },
  summary:
    "Controls which account pool this live plain LLM-endpoint key bills, which models it may call, and whether calls " +
    "count as the operator's own. Changes are saved together with Save changes and take effect on the next call; if a " +
    "key's bound pool was deleted, choose another pool here or revoke the key.",
  skills: ["ui-endpoints"],
});

export const KEY_CREATED_ASSIST_DEF = defineAssist({
  id: "api-keys-created",
  title: "API key created",
  coverage: {
    level: "info",
    notes: "Only the operator can copy and store the one-time key shown in this dialog.",
  },
  summary:
    "The new key is visible exactly once. Copy it into the external app's secure credential store before closing " +
    "this dialog; Arc keeps only the safe prefix and cannot show the full key again.",
  skills: ["ui-endpoints"],
});

export const HARNESS_KEY_DIALOG_ASSIST_DEF = defineAssist({
  id: "api-keys-harness-key",
  title: "Harness key",
  coverage: {
    level: "info",
    notes: "Creating, pasting and reissuing a harness key are operator-only actions in this dialog; the assistant never sees a key.",
  },
  summary:
    "This dialog holds the same key picker as the MCP page. It creates a harness key (a name, what it may do as " +
    "toggles with Read, Chat, Decide, Notify and Memory on and Owner off, and an expiry), or takes an existing one: " +
    "paste the key the operator saved, or reissue it, which gives the same key a new secret and stops the old one at " +
    "once. The held key is shown masked with Show and Copy, and the harness steps below it (Claude Code, Codex, " +
    "Cursor, VS Code, Other; Let the agent do it or Do it myself) carry it. Closing the dialog forgets the key.",
  skills: ["ui-endpoints", "ui-mcp"],
});

export const KEY_REVOKE_ASSIST_DEF = defineAssist({
  id: "api-keys-revoke",
  title: "Revoke API key",
  coverage: {
    level: "info",
    notes: "Revocation is an operator-only security action in this confirmation dialog.",
  },
  summary:
    "Revoking this key immediately stops every external app using it. The action cannot be undone; create a " +
    "replacement key if access is needed again.",
  skills: ["ui-endpoints"],
});
