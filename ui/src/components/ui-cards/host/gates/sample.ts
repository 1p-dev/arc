/**
 * The sample card the gates render and measure: every one of the five
 * placeholder views, one data binding, one template child list and two actions, in
 * the flat v0.9.1 wire shape and the S2 record around it. The catalogue's version
 * comes from the cards chunk as an argument (gates/mount.tsx says why).
 */
import type { CardRecord } from "../cardRecord";
import type { GateCanon } from "./mount";

export const sampleCard = ({ A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION }: GateCanon): CardRecord => ({
  version: A2UI_VERSION,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  uiId: "ui_gatesamplecard000000",
  sessionKey: "agent:main:aa:gate",
  projectId: null,
  title: "Five views, one surface",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["title", "name", "echo", "items", "actions"] },
      { id: "title", component: "Text", text: "Five views, one surface", variant: "h3" },
      { id: "name", component: "TextField", label: "Your name", value: { path: "/name" } },
      { id: "echo", component: "Text", text: { path: "/name" } },
      { id: "items", component: "Column", children: { componentId: "item", path: "/items" } },
      { id: "item", component: "Text", text: { path: "label" } },
      { id: "actions", component: "Row", justify: "end", children: ["dismiss", "confirm"] },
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
});
