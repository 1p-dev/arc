import { CONNECTIONS_PAGE_PATH } from "./runtime.js";
import type { ConnectionManifest } from "./types.js";

/** The page's own address for connecting one provider: it opens that provider's steps. */
export function connectPagePath(adapter: string): string {
  return `${CONNECTIONS_PAGE_PATH}?connect=${encodeURIComponent(adapter)}`;
}

/**
 * What an agent shows when something is not connected: `ui_show` with these
 * arguments as they are. Connecting needs the person, and the page runs the same
 * steps for any agent, including one that may not run a setup itself.
 */
export function connectCard(manifest: Pick<ConnectionManifest, "id" | "label" | "brokered">) {
  const brokered = manifest.brokered;
  if (brokered?.offered === true) {
    return {
      title: `Connect ${manifest.label}`,
      components: [
        { id: "root", component: "Column", children: ["what", "go"] },
        {
          id: "what",
          component: "Text",
          text: `${manifest.label} is not connected yet. Sign in in your browser: no app setup needed.`,
        },
        { id: "go", component: "Link", href: connectPagePath(manifest.id), label: `Connect ${manifest.label}` },
      ],
    };
  }
  if (brokered && brokered.offered === false) {
    return {
      title: `Connect ${manifest.label}`,
      components: [
        { id: "root", component: "Column", children: ["what", "reason", "go"] },
        {
          id: "what",
          component: "Text",
          text: `${manifest.label} is not connected yet. You can connect it with your own app in your browser.`,
        },
        {
          id: "reason",
          component: "Text",
          text: brokered.reason,
        },
        { id: "go", component: "Link", href: connectPagePath(manifest.id), label: `Connect ${manifest.label}` },
      ],
    };
  }
  return {
    title: `Connect ${manifest.label}`,
    components: [
      { id: "root", component: "Column", children: ["what", "go"] },
      {
        id: "what",
        component: "Text",
        text: `${manifest.label} is not connected yet. It takes a minute, in your browser.`,
      },
      { id: "go", component: "Link", href: connectPagePath(manifest.id), label: `Connect ${manifest.label}` },
    ],
  };
}

/** Guidance paired with the Google setup offer card so any agent offers it first and loads the skill next. */
export const GOOGLE_SETUP_OFFER_NOTE =
  'When the person wants their Google account (Gmail included) connected, show this card first and alone with ui_show before any form, question or link, then stop and wait for the answer (skip it only if they already said how they want to do it or said it is for an organisation). Put its words in the person\'s language, and say "Google account" instead of "Gmail" where they want something other than, or more than, Gmail. Once they have chosen (or said it is for an organisation), load the google-workspace skill before continuing.';

/** First card for connecting a personal Google account; matches `runtime/assets/skills/google-workspace/SKILL.md`. */
export function googleSetupOfferCard() {
  return {
    title: "Connect your Gmail",
    summary:
      "This takes a few settings on Google's own pages. I can do them with you in your browser, through a small extension called Sidekick: you choose what I can see and do there. You sign in, accept Google's terms and download one file. It works with a free Gmail account, with no admin and no cost.",
    components: [
      { id: "root", component: "Column", children: ["buttons"] },
      { id: "buttons", component: "Row", children: ["together", "myself"] },
      {
        id: "together",
        component: "Button",
        variant: "primary",
        label: "Do it with me (recommended)",
        action: { event: { name: "set_up_together" } },
      },
      {
        id: "myself",
        component: "Button",
        label: "I'll do it myself",
        action: { event: { name: "set_up_myself" } },
      },
    ],
    finalActions: ["set_up_together", "set_up_myself"],
  };
}
