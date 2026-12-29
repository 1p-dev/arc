import { defineAssist } from "@/site-assist/schema";

/**
 * Site assist for the Apps page (building-page-assistant). The `arc-apps` skill holds how apps work. The assistant
 * reads the list with the `apps` tool (`list`, `placements`) and puts an app on the menu or takes it off with
 * `place` and `unplace`; opening an app is the operator's alone, so Open is a link for them.
 */
export const APPS_PAGE_ASSIST_DEF = defineAssist({
  id: "apps",
  title: "Apps",
  coverage: {
    level: "partial",
    notes:
      "The assistant lists apps with the `apps` tool and arranges pages and the ribbon with `place`/`unplace`, `pages`/`page_*` and `rail`/`rail_*`, " +
      "on the operator's turns and work they passed on. Opening an app is the operator's: the assistant gives the link and does not open it.",
  },
  summary:
    "The Apps page: every Arc app, one row each, Arc's own first and then the apps of the project on screen (or of every " +
    "project in All projects). A row shows the app's title, one line on what it is and where it comes from, Arc or a " +
    "project's name. An app that opens as a page, Arc's own or a project's, has an Open link and an On the menu switch: " +
    "on puts the app on the ribbon, off takes it off, and the switch applies at once. A project's app opens as Arc's " +
    "own do, with no approval step, and stays with its own project. An app that does not read says what is wrong. The page updates by itself when an app is added, fixed or placed.",
  skills: ["arc-apps"],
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
