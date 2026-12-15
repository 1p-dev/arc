/** @vitest-environment jsdom */

/**
 * The disconnect confirm in mai's shape (Frank, 7 Dec 2026 13:14, "this modal is still broken"): six chats with long
 * titles and two routing places. Routing places read in plain words linked to their pages, the list is cut across
 * groups with "and N more", and each long name keeps its full text on hover. The drawn layout (buttons inside the
 * box, no row wider than it) is measured in a real browser by `dev-cards/gallery-disconnect-dialog.shoot.mjs`.
 */

import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentOrJobPlaceOf,
  pickNamedReferences,
  referencePlaceOf,
  routingPlaceOf,
  settingPlaceOf,
} from "@/components/settings/disconnectReferencePlace";
import type { DisconnectReference, ReferencesLeft } from "@/gateway/disconnectReferences";

const LONG = "hey, can you make a picture of a top down laptop on a wooden desk with a coffee cup and a notebook beside it";

vi.mock("@/components/cron/useChatDeliveryTitle", () => ({
  useChatDeliveryTitle: (key: string) => (key.endsWith(":1") ? LONG : `Chat ${key.split(":").at(-1)}`),
}));

import { DisconnectReferencesDialog } from "@/components/settings/DisconnectReferencesDialog";

afterEach(cleanup);

const chat = (n: number): DisconnectReference => ({
  group: "chats",
  where: `chat agent:main:aa:${n} providerOverride`,
  sessionKey: `agent:main:aa:${n}`,
});

const MAI: ReferencesLeft = {
  from: "codex",
  message: "",
  counts: { harnessAgents: 0, cronJobs: 0, chats: 6, routing: 2, settings: 0 },
  total: 8,
  references: [
    chat(1),
    chat(2),
    chat(3),
    chat(4),
    chat(5),
    chat(6),
    { group: "routing", where: "routing setting default" },
    { group: "routing", where: "routing setting harnessPool:codex" },
  ],
  more: 0,
  unread: [],
  fingerprint: "fp",
};

describe("DisconnectReferencesDialog in mai's shape", () => {
  it("names routing places in plain words with their pages, cuts the list across groups, and keeps full titles", () => {
    render(
      <MemoryRouter>
        <DisconnectReferencesDialog name="family@example.com" left={MAI} onCancel={() => {}} onConfirm={() => {}} />
      </MemoryRouter>,
    );
    const dialog = screen.getByRole("alertdialog");
    const places = dialog.querySelector("[data-disconnect-places]") as HTMLElement;
    const items = within(places).getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual([
      LONG,
      "Chat 2",
      "Chat 3",
      "Chat 4",
      "Default model order",
      "Codex coding harness accounts",
      "and 2 more",
    ]);

    expect(within(places).getByRole("link", { name: "Default model order" })).toHaveAttribute("href", "/admin/routing");
    expect(within(places).getByRole("link", { name: "Codex coding harness accounts" })).toHaveAttribute(
      "href",
      "/admin/harnesses/codex",
    );
    expect(within(places).getByRole("link", { name: LONG })).toHaveAttribute("title", LONG);
    expect(dialog.textContent).not.toContain("routing setting");
    expect(dialog.textContent).not.toContain("harnessPool");

    // One track that cannot grow past the box, a body that scrolls, and a window no taller than the screen.
    expect(dialog.className).toContain("grid-cols-[minmax(0,1fr)]");
    expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect((dialog.querySelector("[data-disconnect-body]") as HTMLElement).className).toContain("overflow-y-auto");
    expect(within(dialog.querySelector("[data-disconnect-buttons]") as HTMLElement).getAllByRole("button")).toHaveLength(2);
  });
});

describe("routingPlaceOf", () => {
  it("words each routing place the runtime names and links it from the web-ui-pages routes", () => {
    expect(routingPlaceOf("routing setting default")).toEqual({ label: "Default model order", href: "/admin/routing" });
    expect(routingPlaceOf("routing setting harnessPool:codex")).toEqual({
      label: "Codex coding harness accounts",
      href: "/admin/harnesses/codex",
    });
    // Every harness opens at its explicit configure path under Harnesses.
    expect(routingPlaceOf("routing setting harnessPool:claude")).toEqual({
      label: "Claude Code coding harness accounts",
      href: "/admin/harnesses/claude",
    });
    expect(routingPlaceOf("routing list fast")).toEqual({ label: "Model list “fast”", href: "/admin/routing?section=rules" });
    expect(routingPlaceOf("routing rule night")).toEqual({ label: "Routing rule “night”", href: "/admin/routing?section=rules" });
  });

  it("never builds a link from a name it cannot trust, and keeps unknown places as the runtime says them", () => {
    expect(routingPlaceOf("routing setting harnessPool:../../x")).toEqual({ label: "routing setting harnessPool:../../x" });
    expect(routingPlaceOf("routing setting harnessPool:a b")).toEqual({ label: "routing setting harnessPool:a b" });
    expect(routingPlaceOf("routing setting kindSeed:chat")).toEqual({ label: "routing setting kindSeed:chat" });
  });
});

describe("settingPlaceOf", () => {
  it("names each 1p.json setting by what it does, linked to Routing & Models' own tab", () => {
    expect(settingPlaceOf("1p.json agents.defaults.model.primary")).toEqual({ label: "Default chat model", href: "/admin/routing" });
    expect(settingPlaceOf("1p.json agents.defaults.model.fallbacks")).toEqual({ label: "Default chat model", href: "/admin/routing" });
    expect(settingPlaceOf("1p.json agents.defaults.imageModel")).toEqual({
      label: "Vision & PDFs model",
      href: "/admin/routing/other/vision",
    });
    expect(settingPlaceOf("1p.json agents.defaults.imageGenerationModel.primary")).toEqual({
      label: "Images model",
      href: "/admin/routing/other/images",
    });
    expect(settingPlaceOf("1p.json tools.web.search.provider")).toEqual({
      label: "Web Search provider",
      href: "/admin/routing/other/web-search",
    });
    expect(settingPlaceOf("1p.json talk.provider")).toEqual({ label: "Voice & Audio setting", href: "/admin/routing/other/voice" });
    expect(settingPlaceOf("1p.json agents.defaults.memorySearch.model")).toEqual({
      label: "Memory search model",
      href: "/admin/routing/other/embeddings",
    });
  });

  it("gives any other path a short name from its own words, never 1p.json", () => {
    expect(settingPlaceOf("1p.json agents.list[3].model")).toEqual({ label: "An agent's own model" });
    expect(settingPlaceOf("1p.json agents.defaults.heartbeat.model")).toEqual({ label: "Heartbeat model setting" });
    expect(settingPlaceOf("1p.json agents.defaults.subagents.model.fallbacks[0]")).toEqual({ label: "Subagents model setting" });
    expect(settingPlaceOf("1p.json channels.someChannel.provider")).toEqual({ label: "Channels some channel provider setting" });
    expect(settingPlaceOf("1p.json agents.defaults.models")).toEqual({ label: "A model setting" });
  });
});

describe("agentOrJobPlaceOf", () => {
  it("links a harness agent to its page and a cron job to Scheduled Jobs, without the model list", () => {
    expect(agentOrJobPlaceOf({ group: "harnessAgents", where: "harness agent robin (codex/gpt-5.5, codex/o4)" })).toEqual({
      label: "Harness agent robin",
      href: "/agents/robin",
    });
    expect(agentOrJobPlaceOf({ group: "cronJobs", where: "cron job Morning summary (a, b) (codex/gpt-5.5)" })).toEqual({
      label: "Scheduled job “Morning summary (a, b)”",
      href: "/cron",
    });
    // An id that is not a plain name gets no link.
    expect(agentOrJobPlaceOf({ group: "harnessAgents", where: "harness agent ../x (codex/m)" })).toEqual({
      label: "harness agent ../x (codex/m)",
    });
    expect(referencePlaceOf({ group: "settings", where: "1p.json agents.defaults.imageModel" }).label).toBe("Vision & PDFs model");
    expect(referencePlaceOf({ group: "routing", where: "routing setting default" }).label).toBe("Default model order");
  });
});

describe("pickNamedReferences", () => {
  it("takes from each group in turn and shows them in group order", () => {
    const refs: DisconnectReference[] = [
      chat(1),
      chat(2),
      chat(3),
      { group: "routing", where: "r1" },
      { group: "harnessAgents", where: "h1" },
      chat(4),
      { group: "routing", where: "r2" },
    ];
    expect(pickNamedReferences(refs, 4).map((r) => r.where)).toEqual([
      "h1",
      "chat agent:main:aa:1 providerOverride",
      "chat agent:main:aa:2 providerOverride",
      "r1",
    ]);
    expect(pickNamedReferences(refs, 100)).toHaveLength(refs.length);
    expect(pickNamedReferences(refs, 0)).toEqual([]);
    expect(pickNamedReferences([], 6)).toEqual([]);
  });
});
