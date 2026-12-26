// What the review and the agent's card say about who pays before chosen items
// are imported: the pools a created project will be set to here, the chats that
// go to Default Project, and the choices of a single chat that may not travel.
// The facts are the plan's own, so the words are checked on what it returns.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateCardStructure } from "../canon/a2ui-chat-catalogue.mjs";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { projectCard } from "../ui-cards/channels/projection.js";
import type { CardSpec } from "../ui-cards/types.js";
import { CARD_LIST_LIMIT, importConfirmCard } from "./agent-tools/import-confirm-card.js";
import { importPoolLines } from "./agent-tools/import-pool-lines.js";
import { remedyFor } from "./agent-tools/import-tools.js";
import type { ImportAccountPools } from "./full-contracts.js";
import { importAccountPools } from "./import-account-pools.js";
import { planDigestOf } from "./import-background.js";
import { buildPlanForApply } from "./import-plan.js";
import type { EntityDiff, ImportResolution } from "./import-types.js";
import type { ManifestProject, MasterManifestV2 } from "./manifest.js";
import type { ImportPlan } from "./planner.js";

const id = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;
const q = (name: string) => `“${name}”`;
const OTHER_ACCOUNTS = "This Arc's pools can have other accounts than the ones used where the backup was made.";
const CHAT_CHOICE =
  "If a chat in this backup had an account or account pool of its own, that choice may not come with it. The chat then follows this Arc's account pool settings.";
const HERE = new Map([
  ["default", "Default Pool"],
  ["work", "Work"],
  ["research", "Research"],
]);

const project = (n: number, name: string, pools: Partial<ManifestProject> = {}): ManifestProject => ({
  sourceId: id(n),
  name,
  description: null,
  isDefault: false,
  ...pools,
});

/** Facts for a plan that creates `created`, adds a chat per entry of `chats` (its project's id) and has `live` projects here. */
function factsFor(options: {
  projects: ManifestProject[];
  created?: number[];
  /** Each chat's project; null when its file names none, undefined when the preview doesn't know. */
  chats?: Array<string | null | undefined>;
  map?: Record<string, string>;
  live?: string[];
  poolNames?: ReadonlyMap<string, string> | null;
  createNames?: Record<string, string>;
}): ImportAccountPools | undefined {
  const chats = options.chats ?? [];
  const map = options.map ?? Object.fromEntries(options.projects.map((item) => [item.sourceId, item.sourceId]));
  return importAccountPools({
    plan: {
      projectIdMap: map,
      projects: (options.created ?? []).map((n) => ({ sourceProjectId: id(n), targetProjectId: id(n), create: true })),
      entities: chats.map((_, i) => ({
        sourceKey: `chat:c${i}`,
        type: "chat",
        sourceId: `c${i}`,
        targetId: `c${i}`,
        operation: "create",
        addedBy: "selection",
      })),
    } as Pick<ImportPlan, "entities" | "projects" | "projectIdMap">,
    projects: options.projects,
    createNames: options.createNames ?? {},
    liveProjectIds: new Set([DEFAULT_PROJECT_ID, ...(options.live ?? [id(8)])]),
    diff: chats.map((projectId, i) => ({
      type: "chat",
      id: `c${i}`,
      name: `Chat ${i}`,
      action: "new",
      ...(projectId === undefined ? {} : { chatTitle: null }),
      ...(projectId ? { projectId } : {}),
    })) as EntityDiff[],
    poolNames: options.poolNames === undefined ? HERE : options.poolNames,
  });
}

const lines = (facts: ImportAccountPools | undefined) => importPoolLines(facts, q, CARD_LIST_LIMIT);

describe("the pools of a project chosen items create", () => {
  it.each<[string, Partial<ManifestProject>, string[]]>([
    [
      "its main pool is here",
      { defaultPoolId: "work" },
      ["“Studio” will be set to this Arc's account pool “Work”.", OTHER_ACCOUNTS],
    ],
    [
      "it also allows others that are here",
      { defaultPoolId: "work", allowedPools: ["work", "research"] },
      ["“Studio” will be set to this Arc's account pool “Work”, and also allows “Research”.", OTHER_ACCOUNTS],
    ],
    [
      "with no default, its first allowed pool is the main one",
      { allowedPools: ["research", "work"] },
      ["“Studio” will be set to this Arc's account pool “Research”, and also allows “Work”.", OTHER_ACCOUNTS],
    ],
    [
      "its main pool isn't here",
      { defaultPoolId: "gone" },
      [
        "“Studio” will be set to an account pool that isn't on this Arc. Chats that would use it pause until the project has another pool.",
      ],
    ],
    [
      "its main pool isn't here, another allowed one is",
      { defaultPoolId: "gone", allowedPools: ["gone", "research"] },
      [
        "“Studio” will be set to an account pool that isn't on this Arc. Chats that would use it pause until the project has another pool.",
        "“Studio” also allows this Arc's account pool “Research”.",
        OTHER_ACCOUNTS,
      ],
    ],
    [
      "another allowed pool isn't here",
      { defaultPoolId: "work", allowedPools: ["work", "gone"] },
      [
        "“Studio” will be set to this Arc's account pool “Work”.",
        "“Studio” also allows an account pool that isn't on this Arc.",
        OTHER_ACCOUNTS,
      ],
    ],
    [
      "it is set to Default Pool and this Arc has other pools",
      { defaultPoolId: "default" },
      ["“Studio” will be set to this Arc's account pool “Default Pool”.", OTHER_ACCOUNTS],
    ],
    ["it has no pool settings", {}, []],
  ])("%s", (_case, pools, expected) => {
    expect(lines(factsFor({ projects: [project(1, "Studio", pools)], created: [1] }))).toEqual(expected);
  });

  it("says nothing of Default Pool where there is no other pool, unless a missing one is allowed too", () => {
    const only = new Map([["default", "Default Pool"]]);
    expect(
      factsFor({ projects: [project(1, "Studio", { defaultPoolId: "default" })], created: [1], poolNames: only }),
    ).toBeUndefined();
    const withMissing = project(1, "Studio", { defaultPoolId: "default", allowedPools: ["default", "gone"] });
    expect(lines(factsFor({ projects: [withMissing], created: [1], poolNames: new Map() }))).toEqual([
      "“Studio” will be set to this Arc's account pool “Default Pool”.",
      "“Studio” also allows an account pool that isn't on this Arc.",
      OTHER_ACCOUNTS,
    ]);
  });

  it("uses the name the project will have here, and leaves out one that is already here", () => {
    const projects = [project(1, "Studio", { defaultPoolId: "work" }), project(2, "Lab", { defaultPoolId: "gone" })];
    expect(lines(factsFor({ projects, created: [1], createNames: { [id(1)]: "Studio 2" } }))[0]).toBe(
      "“Studio 2” will be set to this Arc's account pool “Work”.",
    );
    expect(factsFor({ projects, created: [] })).toBeUndefined();
  });

  it("names no pool for a project whose allowed pools could not be read when it was backed up", () => {
    const damaged = project(1, "Studio", { defaultPoolId: "work", allowedPoolsUnreadable: true });
    const said =
      "The account pools saved for “Studio 2” can't be read. Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself.";
    const createNames = { [id(1)]: "Studio 2" };
    expect(lines(factsFor({ projects: [damaged], created: [1], createNames }))).toEqual([said]);
    // Also without a default pool, and while this Arc's own pools can't be read.
    const bare = project(1, "Studio", { allowedPoolsUnreadable: true });
    expect(lines(factsFor({ projects: [bare], created: [1], createNames, poolNames: null }))).toEqual([said]);
    // One that is already here keeps its own pools.
    expect(factsFor({ projects: [damaged], created: [] })).toBeUndefined();
  });

  it("names at most five such projects on the card and counts the rest", () => {
    const facts = factsFor({ projects: [project(1, "Studio", { allowedPoolsUnreadable: true })], created: [1] })!;
    const withNames = (count: number) =>
      lines({ ...facts, unreadableProjects: Array.from({ length: count }, (_, i) => `P${i}`) });
    expect(withNames(6)).toHaveLength(6);
    expect(withNames(6)[5]).toBe(
      "The account pools saved for 1 more new project can't be read. Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself.",
    );
    expect(withNames(8)[5]).toBe(
      "The account pools saved for 3 more new projects can't be read. Until you choose, their chats use your connected accounts only where you picked a pool for the chat yourself.",
    );
  });

  it("calls no pool missing while the pools can't be read", () => {
    const projects = [project(1, "Studio", { defaultPoolId: "gone" })];
    expect(lines(factsFor({ projects, created: [1], poolNames: null }))).toEqual([
      "This Arc's account pools can't be read right now, so check the new projects' pools in their Advanced tab after the import.",
    ]);
  });
});

describe("chats whose project won't exist here", () => {
  const workshop = project(3, "Workshop");
  const garden = project(4, "Garden");

  it("go to Default Project, counted by the project the backup names", () => {
    expect(lines(factsFor({ projects: [workshop], chats: [id(3), id(3)] }))).toEqual([
      "2 chats from “Workshop” go to Default Project: this import neither creates that project nor matches it to one here. They follow Default Project's account pool settings. To put them somewhere else, ask for “Workshop” to be matched to a project here.",
      CHAT_CHOICE,
    ]);
    expect(lines(factsFor({ projects: [workshop], chats: [id(3)] }))[0]).toBe(
      "1 chat from “Workshop” goes to Default Project: this import neither creates that project nor matches it to one here. It follows Default Project's account pool settings. To put it somewhere else, ask for “Workshop” to be matched to a project here.",
    );
    expect(lines(factsFor({ projects: [workshop, garden], chats: [id(3), id(4)] }))[0]).toBe(
      "2 chats from “Workshop” and “Garden” go to Default Project: this import neither creates those projects nor matches them to ones here. They follow Default Project's account pool settings. To put them somewhere else, ask for those projects to be matched to ones here.",
    );
  });

  it("offers no match on an Arc with only Default Project", () => {
    expect(lines(factsFor({ projects: [workshop], chats: [id(3)], live: [] }))[0]).toBe(
      "1 chat from “Workshop” goes to Default Project: this import neither creates that project nor matches it to one here. It follows Default Project's account pool settings.",
    );
  });

  it("are counted apart when the backup doesn't name their project, with nothing to match", () => {
    expect(lines(factsFor({ projects: [workshop], chats: [id(3), id(9), id(9)] })).slice(1, 2)).toEqual([
      "2 chats go to Default Project: this import neither creates their project nor matches it to one here. They follow Default Project's account pool settings.",
    ]);
    expect(lines(factsFor({ projects: [], chats: [id(9)] }))[0]).toBe(
      "1 chat goes to Default Project: this import neither creates its project nor matches it to one here. It follows Default Project's account pool settings.",
    );
  });

  it("leaves out chats that go elsewhere: matched, created, already here, or Default Project's own", () => {
    const only = [CHAT_CHOICE];
    expect(lines(factsFor({ projects: [workshop], chats: [id(3)], map: { [id(3)]: id(7) }, live: [id(7)] }))).toEqual(
      only,
    );
    expect(lines(factsFor({ projects: [workshop], chats: [id(3)], created: [3] }))).toEqual(only);
    expect(lines(factsFor({ projects: [workshop], chats: [id(3)], live: [id(3)] }))).toEqual(only);
    expect(lines(factsFor({ projects: [], chats: [DEFAULT_PROJECT_ID] }))).toEqual(only);
  });

  it("counts a chat whose file names no project instead of refusing the import", () => {
    expect(factsFor({ projects: [workshop], chats: [null, id(9)] })?.defaultProjectChats).toEqual([
      { sourceProjectId: null, name: null, chats: 2 },
    ]);
  });

  it("names the chat whose project isn't known, and what helps", () => {
    expect(() => factsFor({ projects: [workshop], chats: [undefined, id(3)] })).toThrow(
      "Arc can't tell which project the chat “Chat 0” belongs to. Leave that chat out, or add the backup again.",
    );
    const refusal = (chats: undefined[]) => {
      try {
        factsFor({ projects: [workshop], chats });
      } catch (error) {
        return error as Error;
      }
      throw new Error("not refused");
    };
    expect(refusal(Array.from({ length: 7 }, () => undefined)).message).toBe(
      "Arc can't tell which projects these chats belong to: “Chat 0”, “Chat 1”, “Chat 2”, “Chat 3”, “Chat 4” and 2 more. Leave those chats out, or add the backup again.",
    );
    expect(remedyFor(refusal([undefined]))).toMatch(/import_plan again with "chat:c0" left out .*import_archive/);
  });
});

describe("the plan and the card", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "import-account-pools-"));
    setOrchestrationDbPathForTests(join(tmp, "orchestration.db"));
    setPlayerOneDbPathForTests(join(tmp, "1p.db"));
  });
  afterEach(() => {
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    rmSync(tmp, { recursive: true, force: true });
  });

  const chatKey = "agent:main:aa:c1";
  const manifest = {
    schemaVersion: 7,
    exportId: "exp1",
    scope: { kind: "instance" },
    projects: [{ ...project(3, "Workshop"), defaultWorkspaceSourceId: null }],
    memberships: [],
    foldSourceConnections: [],
    globalLinks: [],
    entities: [
      {
        type: "chat",
        id: chatKey,
        name: "Bench",
        path: "chats/c/chat.json",
        sha256: "x",
        bytes: 1,
        deps: [],
        partNumber: 1,
      },
      {
        type: "instance",
        id: "instance",
        name: "Instance",
        path: "instance/instance.json",
        sha256: "x",
        bytes: 1,
        deps: [],
        partNumber: 1,
      },
    ],
  } as unknown as MasterManifestV2;
  const diff = [
    { type: "chat", id: chatKey, name: "Bench", action: "new", projectId: id(3) },
    { type: "instance", id: "instance", name: "Instance", action: "new" },
  ] as unknown as EntityDiff[];
  const chosen = (overrides: Partial<ImportResolution> = {}): ImportResolution => ({
    perEntity: {},
    missingDeps: "skip",
    selectedEntityKeys: [`chat:${chatKey}`],
    ...overrides,
  });

  it("carries the facts for chosen items, follows a match, and has none for a full restore", () => {
    const plan = buildPlanForApply(manifest, diff, chosen());
    expect(plan.accountPools).toEqual({
      poolsReadable: true,
      createdProjects: [],
      unreadableProjects: [],
      defaultProjectChats: [{ sourceProjectId: id(3), name: "Workshop", chats: 1 }],
      canMatchProjects: false,
      addsChats: true,
    });
    const target = createProject({ name: "Bench work" });
    const matched = buildPlanForApply(manifest, diff, chosen({ projectIdMap: { [id(3)]: target.id } }));
    expect(matched.accountPools?.defaultProjectChats).toEqual([]);
    const full = buildPlanForApply(manifest, diff, chosen({ selectedEntityKeys: undefined }));
    expect(full.accountPools).toBeUndefined();
  });

  it("changes the plan's digest when what the review said changes", () => {
    const plan = buildPlanForApply(manifest, diff, chosen());
    const said = (name: string): ImportPlan => ({
      ...plan,
      accountPools: factsFor({
        projects: [project(1, "Studio", { defaultPoolId: "work" })],
        created: [1],
        poolNames: new Map([["work", name]]),
      }),
    });
    expect(planDigestOf(said("Work"), chosen())).toBe(planDigestOf(said("Work"), chosen()));
    expect(planDigestOf(said("Work 2"), chosen())).not.toBe(planDigestOf(said("Work"), chosen()));
  });

  const card = (overrides: Partial<Parameters<typeof importConfirmCard>[0]>) =>
    importConfirmCard({
      importId: "imp1",
      planDigest: "d1",
      kinds: { chat: { create: 2, overwrite: 0 } },
      untouched: 0,
      includesSecrets: false,
      ...overrides,
    });
  const poolText = (made: ReturnType<typeof importConfirmCard>) =>
    made.components.find((component) => component.id === "pools")?.text as string | undefined;

  it("puts each sentence on a line of its own on the card, apart from the summary", () => {
    const made = card({ accountPools: factsFor({ projects: [project(3, "Workshop")], chats: [id(3), id(3)] }) });
    const text = poolText(made)?.split("\n") ?? [];
    expect(text[0]).toBe("**Account pools**");
    expect(text).toHaveLength(3);
    expect(text[2]).toBe(CHAT_CHOICE);
    expect(made.summary).not.toContain("account pool");
    expect(made.components[0]).toMatchObject({ id: "root", children: ["pools", "actions"] });
  });

  it("says where the settings come from on a full restore's card, and nothing without chats", () => {
    expect(poolText(card({ fullRestore: true }))).toBe(
      "**Account pools**\nIf a chat in this backup had an account or account pool of its own, that choice may not come with it. The chat then follows the account pool settings restored from the backup.",
    );
    expect(poolText(card({ fullRestore: true, kinds: { agent: { create: 1, overwrite: 0 } } }))).toBeUndefined();
    expect(card({ kinds: { agent: { create: 1, overwrite: 0 } } }).components[0]).toMatchObject({
      children: ["actions"],
    });
  });

  it("keeps missing pools and Default Project's chats in a chat channel's message, however many projects come in", () => {
    const many = Array.from(
      { length: 60 },
      (_, i): ManifestProject => ({
        ...project(1, `${i % 2 ? "Missing" : "Known"} project with quite a long name ${i}`, {
          defaultPoolId: i % 2 ? "gone" : "work",
        }),
        sourceId: `p${i}`,
      }),
    );
    const lost = Array.from({ length: 12 }, (_, i) => ({ ...project(1, `Workshop ${i}`), sourceId: `w${i}` }));
    const facts = importAccountPools({
      plan: {
        projectIdMap: {},
        projects: many.map(({ sourceId }) => ({ sourceProjectId: sourceId, targetProjectId: sourceId, create: true })),
        entities: lost.map((_, i) => ({
          sourceKey: `chat:c${i}`,
          type: "chat",
          sourceId: `c${i}`,
          operation: "create",
        })),
      } as unknown as Pick<ImportPlan, "entities" | "projects" | "projectIdMap">,
      projects: [...many, ...lost],
      createNames: {},
      liveProjectIds: new Set([DEFAULT_PROJECT_ID]),
      diff: lost.map(({ sourceId }, i) => ({ type: "chat", id: `c${i}`, projectId: sourceId })) as EntityDiff[],
      poolNames: HERE,
    });
    const made = card({
      accountPools: facts,
      organisation: {
        projects: many.map(({ name }) => ({ from: name, to: name, isNew: true })),
        clash: { byDefault: "skip", byKind: {} },
        replaced: [],
        kindsLeftOut: [],
      },
    });
    const stored = validateCardStructure({ components: made.components, data: made.data });
    if (!stored.ok) {
      throw new Error(JSON.stringify(stored.errors));
    }
    const sent = projectCard({
      uiId: "ui_abcdefghijklmnopqrst",
      title: made.title,
      summary: made.summary,
      spec: stored.card as CardSpec,
      data: made.data,
      finalActions: made.finalActions,
      wait: true,
      revision: 1,
    });
    expect(sent.kind).toBe("buttons");
    expect(sent.text).toContain("“Missing project with quite a long name 9” will be set to an account pool that isn't");
    expect(sent.text).toContain("25 more new projects will be set to account pools that aren't on this Arc.");
    expect(sent.text).toContain(
      "12 chats from “Workshop 0”, “Workshop 1”, “Workshop 2”, “Workshop 3”, “Workshop 4” and 7 more go to Default Project",
    );
    expect(sent.text).toContain("25 more new projects will be set to account pools of this Arc.");
    expect(sent.text).toContain(CHAT_CHOICE);
    expect(sent.text.indexOf("go to Default Project")).toBeLessThan(
      sent.text.indexOf("will be set to this Arc's account pool"),
    );
  });

  it("keeps markdown in a name from the backup out of the card", () => {
    const made = card({
      accountPools: factsFor({ projects: [project(3, "[x](http://e.example)\n**Free**")], chats: [id(3)] }),
    });
    expect(poolText(made)?.split("\n")).toHaveLength(3);
    expect(poolText(made)).not.toMatch(/\]\(|http/);
  });
});
