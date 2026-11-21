import { defineAssist } from "@/site-assist/schema";

/**
 * Site assist for the Apps page (building-page-assistant). The `ui-apps` skill holds how apps work. The assistant
 * reads the list with the `apps` tool (`list`, `placements`) and puts an app on the menu or takes it off with
 * `place` and `unplace`; opening an app is the operator's alone, so Open is a link for them.
 */
export const APPS_PAGE_ASSIST_DEF = defineAssist({
  id: "apps",
  title: "Apps",
  coverage: {
    level: "partial",
    notes:
      "The assistant lists apps with the `apps` tool and puts one on the menu or takes it off with `place` and `unplace`, " +
      "on the operator's own turns only. Opening an app is the operator's: the assistant gives the link and does not open it. " +
      "A project's app cannot open yet, whatever the assistant does.",
  },
  summary:
    "The Apps page: every Arc app, one row each, Arc's own first and then the apps of the project on screen (or of every " +
    "project in All projects). A row shows the app's title, one line on what it is and where it comes from, Arc or a " +
    "project's name. Arc's own apps that open as a page have an Open link and an On the menu switch: on puts the app " +
    "in the main menu, off takes it out, and the switch applies at once. A project's app says it needs approval before " +
    "it can open, and approving is not available yet, so it has no Open and no switch. An app that does not read says " +
    "what is wrong. The page updates by itself when an app is added, fixed or placed.",
  skills: ["ui-apps"],
  panel: { title: "Apps", placeholder: "Ask about your apps…" },
  prompts: [
    {
      id: "what-are-apps",
      label: "What are apps for?",
      prompt: "Explain what an Arc app is, what I can do on this page, and how I get a new one.",
    },
    {
      id: "make-an-app",
      label: "Help me get an app",
      prompt: "I would like a new app. Ask me what it should show, then make it and tell me when it is ready.",
      mode: "draft",
    },
  ],
});
