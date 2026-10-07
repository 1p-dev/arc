/**
 * The sample card the gates render and measure: every one of the five
 * placeholder views, one data binding, one template list and two actions, in
 * the flat v0.9.1 wire shape and the S2 record around it.
 */
import type { CardRecord } from "../cardRecord";

export const SAMPLE_CARD: CardRecord = {
  version: "v0.9.1",
  catalogue: "easy-chat@1",
  uiId: "ui_gatesamplecard000000",
  sessionKey: "agent:main:aa:gate",
  projectId: null,
  title: "Five views, one surface",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["title", "name", "echo", "items", "actions"] },
      { id: "title", component: "Text", text: "Five views, one surface", usageHint: "h3" },
      { id: "name", component: "TextField", label: "Your name", value: { path: "/name" } },
      { id: "echo", component: "Text", text: { path: "/name" } },
      { id: "items", component: "Column", children: { componentId: "item", path: "/items" } },
      { id: "item", component: "Text", text: { path: "label" } },
      { id: "actions", component: "Row", distribution: "end", children: ["dismiss", "confirm"] },
      { id: "dismiss", component: "Button", label: "Cancel", action: { event: { name: "dismiss" } } },
      {
        id: "confirm",
        component: "Button",
        label: "Confirm",
        variant: "primary",
        action: { event: { name: "confirm", context: { name: { path: "/name" } } } },
      },
    ],
  },
  data: { name: "Ada", items: [{ label: "first item" }, { label: "second item" }, { label: "third item" }] },
  finalActions: ["confirm", "dismiss"],
  wait: true,
  round: 1,
  revision: 1,
  state: "open",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: null,
  notes: null,
  createdAt: "2026-10-07T00:00:00.000Z",
  updatedAt: "2026-10-07T00:00:00.000Z",
  answeredEntryId: null,
};
