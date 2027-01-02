import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppsRail } from "../../apps/rail-store.js";
import { RAIL_ENTRY_KINDS, RAIL_FIXED_BOTTOM_KEYS, RAIL_FIXED_TOP_KEYS, RAIL_ZONES } from "../../apps/rail.js";
import type { AppsService } from "../../apps/service.js";
import type { SidebarLayout } from "../../apps/sidebar-layout.js";
import type { AgentProfileId } from "../agent-profiles/table.js";
import { createAppsTool, type AppsToolContext } from "./apps-tool.js";
import { AppsInput } from "./registry/tool-schemas.js";

const turn = vi.hoisted(() => ({ refusal: undefined as undefined | "reach" | "outside" }));
vi.mock("./inside-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inside-turn.js")>()),
  readInsideTurnRefusal: () => turn.refusal,
}));

const INBOX = { kind: "builtin", ref: "inbox" } as const;
const WHOLE = [{ ...INBOX, zone: "top" as const, addedBy: "system" as const }];
const change = vi.fn<AppsRail["change"]>(async () => ({ ok: true, entries: [] }));
const full = vi.fn<AppsRail["full"]>(() => WHOLE);
const service = {} as AppsService;
let profile: AgentProfileId;
let layout: SidebarLayout;

beforeEach(() => {
  turn.refusal = undefined;
  profile = "worker";
  layout = "ribbon";
  change.mockClear();
  full.mockClear();
});

async function run(params: Record<string, unknown>, ctx: AppsToolContext = { sessionKey: "agent:helper:aa:x" }) {
  const tool = createAppsTool(ctx, {
    service: () => service,
    rail: () => ({ read: () => [], full, change }),
    sidebarLayout: () => layout,
    projectOf: () => "11111111-1111-4111-8111-111111111111",
    profileOf: () => profile,
  });
  const result = (await tool.execute("c", params)) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

const CHANGES = [
  ["rail_add", "add"],
  ["rail_remove", "remove"],
  ["rail_move", "move"],
] as const;

describe("the apps tool's rail actions", () => {
  it("name the same kinds of entry and zones in the schema as the store knows", () => {
    expect([...AppsInput.properties.entry.properties.kind.enum]).toEqual([...RAIL_ENTRY_KINDS]);
    expect([...AppsInput.properties.zone.enum]).toEqual([...RAIL_ZONES]);
    expect([...AppsInput.properties.before.properties.kind.enum]).toEqual([...RAIL_ENTRY_KINDS]);
  });

  it.each(["worker", "coding"] as const)(
    "read and change the rail for a %s agent, marked with that agent",
    async (name) => {
      profile = name;
      expect(await run({ action: "rail" })).toMatchObject({
        entries: WHOLE,
        fixed: { top: [...RAIL_FIXED_TOP_KEYS], bottom: [...RAIL_FIXED_BOTTOM_KEYS] },
      });
      for (const [action, op] of CHANGES) {
        expect(await run({ action, entry: INBOX, zone: "bottom", addedBy: "person" }), action).toMatchObject({
          entries: WHOLE,
        });
        expect(change).toHaveBeenLastCalledWith(
          { op, entry: INBOX, zone: "bottom" },
          { addedBy: "agent:helper", pages: service },
        );
      }
    },
  );

  it.each([
    ["a turn from outside", "outside" as const, "outside this installation"],
    ["a sandboxed session", "reach" as const, "sandboxed session"],
  ])("are refused on %s, reading included", async (_name, refusal, words) => {
    turn.refusal = refusal;
    for (const action of ["rail", ...CHANGES.map(([changed]) => changed)]) {
      const refused = await run({ action, entry: INBOX });
      expect(refused, action).toMatchObject({ error: "owner_only" });
      expect(refused.message, action).toContain(words);
    }
    expect(full).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it("are refused without a chat, and on an entry, zone or before that does not read", async () => {
    expect(await run({ action: "rail_add", entry: INBOX }, {})).toMatchObject({ error: "no_chat" });
    for (const params of [
      {},
      { entry: { kind: "user", ref: "x" } },
      { entry: INBOX, zone: "middle" },
      { entry: INBOX, before: "chats" },
    ]) {
      expect(await run({ action: "rail_move", ...params })).toMatchObject({ error: "invalid_params" });
    }
    expect(change).not.toHaveBeenCalled();
  });

  it("pass the store's refusal on", async () => {
    change.mockResolvedValueOnce({ ok: false, code: "not_allowed", message: "Inbox can't be taken off." });
    expect(await run({ action: "rail_remove", entry: INBOX })).toMatchObject({
      error: "not_allowed",
      message: "Inbox can't be taken off.",
    });
  });

  it("omit ribbonHidden and note when the ribbon is active", async () => {
    layout = "ribbon";
    const read = await run({ action: "rail" });
    expect(read).not.toHaveProperty("ribbonHidden");
    expect(read).not.toHaveProperty("note");

    for (const [action] of CHANGES) {
      const result = await run({ action, entry: { kind: "chat", ref: "agent:main:chat-1" } });
      expect(result, action).not.toHaveProperty("ribbonHidden");
      expect(result, action).not.toHaveProperty("note");
    }
  });

  it("still save and tell the agent when Compact Sidebar hides the ribbon", async () => {
    layout = "compact";

    const read = await run({ action: "rail" });
    expect(read).toMatchObject({ entries: WHOLE, ribbonHidden: true });
    expect(read.note).toContain("Compact Sidebar");
    expect(read.note).toContain("project selector");
    expect(read.note).toContain("sidebar menu");

    const projectId = "11111111-1111-4111-8111-111111111111";
    const addProject = await run({ action: "rail_add", entry: { kind: "project", ref: projectId } });
    expect(addProject).toMatchObject({ ok: true, entries: WHOLE, ribbonHidden: true });
    expect(addProject.note).toContain("pinned in the project selector");
    expect(addProject.note).toContain("Compact Sidebar");

    const removeProject = await run({ action: "rail_remove", entry: { kind: "project", ref: projectId } });
    expect(removeProject).toMatchObject({ ok: true, entries: WHOLE, ribbonHidden: true });
    expect(removeProject.note).toContain("unpinned in the project selector");

    const addPage = await run({ action: "rail_add", entry: { kind: "page", ref: "schedule" } });
    expect(addPage).toMatchObject({ ok: true, entries: WHOLE, ribbonHidden: true });
    expect(addPage.note).toContain("added to the sidebar menu");

    const removePage = await run({ action: "rail_remove", entry: { kind: "page", ref: "schedule" } });
    expect(removePage).toMatchObject({ ok: true, entries: WHOLE, ribbonHidden: true });
    expect(removePage.note).toContain("removed from the sidebar menu");

    for (const [action, entry] of [
      ["rail_add", { kind: "chat", ref: "agent:main:chat-1" }],
      ["rail_remove", { kind: "agent", ref: "scout" }],
      ["rail_add", INBOX],
      ["rail_move", { kind: "project", ref: projectId }],
      ["rail_move", { kind: "page", ref: "schedule" }],
    ] as const) {
      const result = await run({ action, entry });
      expect(result, `${action}:${entry.kind}`).toMatchObject({ ok: true, entries: WHOLE, ribbonHidden: true });
      expect(result.note, `${action}:${entry.kind}`).toContain(
        "will not appear on screen until they switch back to the ribbon",
      );
    }
    expect(change).toHaveBeenCalledTimes(9);
  });

  it("marks agent-driven place, unplace, page_create and page_update calls with agent:<id> for the rail", async () => {
    const place = vi.fn(async () => ({ ok: true as const, placements: { page: [], panel: [], tile: [], window: [] } }));
    const unplace = vi.fn(async () => ({
      ok: true as const,
      placements: { page: [], panel: [], tile: [], window: [] },
    }));
    const createPage = vi.fn(async () => ({ ok: true as const, pages: [] }));
    const updatePage = vi.fn(async () => ({ ok: true as const, pages: [] }));
    const stubService = { place, unplace, createPage, updatePage } as unknown as AppsService;
    const tool = createAppsTool(
      { sessionKey: "agent:helper:aa:x", senderIsOwner: true },
      {
        service: () => stubService,
        rail: () => ({ read: () => [], full, change }),
        projectOf: () => "11111111-1111-4111-8111-111111111111",
        profileOf: () => "worker",
      },
    );
    await tool.execute("c", { action: "place", source: "arc", name: "arc-live", place: "page" });
    expect(place).toHaveBeenLastCalledWith({
      ref: { source: "arc", name: "arc-live" },
      place: "page",
      railAddedBy: "agent:helper",
    });

    await tool.execute("c", { action: "unplace", source: "arc", name: "arc-live", place: "page" });
    expect(unplace).toHaveBeenLastCalledWith({
      ref: { source: "arc", name: "arc-live" },
      place: "page",
      railAddedBy: "agent:helper",
    });

    await tool.execute("c", { action: "page_create", id: "ops", title: "Ops", onMenu: true });
    expect(createPage).toHaveBeenLastCalledWith({
      id: "ops",
      title: "Ops",
      onMenu: true,
      actor: "owner-turn",
      railAddedBy: "agent:helper",
    });

    await tool.execute("c", { action: "page_update", id: "ops", onMenu: true });
    expect(updatePage).toHaveBeenLastCalledWith({
      id: "ops",
      onMenu: true,
      actor: "owner-turn",
      railAddedBy: "agent:helper",
    });
  });
});
