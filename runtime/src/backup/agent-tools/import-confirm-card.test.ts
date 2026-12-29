import { describe, expect, it } from "vitest";
import { validateCardStructure } from "../../canon/a2ui-chat-catalogue.mjs";
import type { CardRecord } from "../../ui-cards/types.js";
import {
  checkImportConfirmation,
  countsByKind,
  formatLeftOutChatKinds,
  importConfirmCard,
  planWarningLines,
  IMPORT_CONFIRM_ACTION,
  quoted,
  type ImportOrganisation,
} from "./import-confirm-card.js";
import { secretsRefusal } from "./import-plan-run.js";

const SESSION = "agent:main:aa:chat-1";
const expected = importConfirmCard({
  importId: "imp-1",
  planDigest: "digest-1",
  kinds: { chat: { create: 12, overwrite: 0 } },
  untouched: 2,
  includesSecrets: false,
});

type Components = CardRecord["spec"]["components"];

/** The catalogue's own normalisation, the form `ui_show` stores a card in (the live check of 2026-11-12). */
function normalize(components: ReadonlyArray<Record<string, unknown>>): Components | null {
  const result = validateCardStructure({ components });
  return result.ok ? result.card.components : null;
}

function asShown(components: ReadonlyArray<Record<string, unknown>>): Components {
  const shown = normalize(components);
  if (!shown) {
    throw new Error("the card does not validate");
  }
  return shown;
}

function stored(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: "ui_abcdefghijklmnopqrst",
    sessionKey: SESSION,
    projectId: null,
    title: expected.title,
    summary: expected.summary,
    spec: { components: asShown(expected.components) },
    data: { ...expected.data },
    finalActions: [...expected.finalActions],
    wait: true,
    round: 1,
    revision: 2,
    state: "answered",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-11-11T10:00:00Z",
    updatedAt: "2026-11-11T10:01:00Z",
    answeredEntryId: "entry-9",
    ...overrides,
  };
}

function check(card: CardRecord | null, sessionKey = SESSION) {
  return checkImportConfirmation({ card, sessionKey, expected, sameSession: (a, b) => a === b, normalize });
}

describe("importConfirmCard", () => {
  it("answers with one final action and carries the import and the plan it was made for", () => {
    expect(expected.finalActions).toEqual([IMPORT_CONFIRM_ACTION]);
    expect(expected.data).toEqual({ importId: "imp-1", planDigest: "digest-1" });
    expect(expected.title).toBe("Import these chats?");
    expect(expected.summary).toBe("Adds **12 chats**. Leaves 2 items as they are.");
  });

  it("says which lists and providers are here under another id, in the page's words, and counts the ones past five", () => {
    const base = { importId: "i", planDigest: "d", kinds: { flow: { create: 1, overwrite: 0 } }, untouched: 0 };
    const other = (code: string, sourceName: string) => ({ code, sourceName });
    const card = importConfirmCard({
      ...base,
      includesSecrets: false,
      warnings: [
        other("contact_list_other_id", "Event **guests**"),
        other("flow_provider_other_id", "Bookings"),
        other("flow_provider_new_id", "Alerts"),
        { ...other("contact_list_other_id", "Staff"), neverBuilt: true as const },
        other("agent_files_replaced", "Nova"),
        { ...other("flow_replaces_other", "Invites"), replacedFlows: ["Digest"] },
        other("fold_source_missing", "Notes"),
      ],
    });
    expect(card.summary).toContain(
      "The contact list ‘Event guests’ is already here under another id. A flow from this backup that uses it won't find it. Ask an agent to set the flow to the list that's here and build it again.",
    );
    expect(card.summary).toContain(
      "The flow provider ‘Bookings’ is already here under another id. A flow from this backup that uses it by its id won't find it. Ask an agent to set the flow to the provider that's here and build it again.",
    );
    expect(card.summary).toContain(
      "The flow provider ‘Alerts’ gets a new id here, because another provider already has its id. A flow from this backup that uses it by its id won't find it. Ask an agent to set the flow to ‘Alerts’ and build it again.",
    );
    expect(card.summary).toContain(
      "The contact list ‘Staff’ is already here under another id. A flow from this backup that uses it won't find it. Ask an agent to set the flow to the list that's here and build it.",
    );
    expect(card.summary).toContain(
      "Nova's own files, such as its role, and its skills are replaced by the backup's. That includes any file at the top of its workspace with the same name. Everything else in the workspace stays.",
    );
    expect(card.summary).toContain(
      "The flow ‘Invites’ from this backup uses the same folder as another flow here, ‘Digest’, and will replace it. To keep ‘Digest’, choose “Keep what's here” for ‘Invites’.",
    );
    expect(card.summary).not.toContain("Notes");

    const lists = (length: number) =>
      importConfirmCard({
        ...base,
        includesSecrets: false,
        warnings: Array.from({ length }, (_, index) => other("contact_list_other_id", `List ${index}`)),
      });
    expect(lists(5).summary).not.toContain("The same is true");
    expect(lists(6).summary).toContain("The same is true of 1 more.");
    const many = lists(7);
    expect(many.summary).toContain("‘List 4’");
    expect(many.summary).not.toContain("‘List 5’");
    expect(many.summary).toContain("The same is true of 2 more.");
  });

  it("says where the files of a workspace go that comes in beside the agent's own", () => {
    expect(planWarningLines([{ code: "workspace_beside", sourceName: "Main files", agentName: "Main" }])).toEqual([
      "The backup's workspace ‘Main files’ comes in as a workspace of its own, beside the one Main uses here. Look there for the files it brings.",
    ]);
  });

  it("says when a new agent comes into a workspace that is already here", () => {
    expect(
      planWarningLines([
        { code: "agent_joins_folder", sourceName: "Main" },
        { code: "agent_joins_replaced", sourceName: "Kai" },
      ]),
    ).toEqual([
      "Main will work in a workspace that is already here. Of Main's own files, such as its role, and its skills, only what is missing there is added. Flows and Memory Spaces you import into that workspace are added or replaced as you chose for each.",
      "Kai will work in a workspace that is already here. Files in it that are also in the backup are replaced, except where something else here stays.",
    ]);
  });

  it("names the other agent whose files go when two agents share a folder", () => {
    expect(planWarningLines([{ code: "agent_shares_folder", sourceName: "Nova", agentName: "Kai" }])).toEqual([
      "Nova and Kai use the same folder here. Overwriting Nova also replaces Kai's role and other files of its own.",
    ]);
  });

  it("says when nothing is written into a folder that is a Memory Space the import leaves as it is", () => {
    expect(
      planWarningLines([
        { code: "workspace_is_memory", sourceName: "Nova files", memoryName: "Notes" },
        { code: "agent_in_memory", sourceName: "Nova", memoryName: "Notes" },
      ]),
    ).toEqual([
      "‘Nova files’ is also the Memory Space ‘Notes’ here, which this import doesn't replace. So no files from the backup are written there.",
      "Nova works in the folder of the Memory Space ‘Notes’, which this import doesn't replace. So Nova's role, other files and skills from the backup aren't written there.",
    ]);
  });

  it("says what stays when a workspace is overwritten and its agent isn't", () => {
    expect(planWarningLines([{ code: "agent_stays", sourceName: "Nova files", agentName: "Nova" }])).toEqual([
      "Nova stays as it is. So the backup's files for its role, knowledge and skills aren't written, nor any other file at the top of its workspace. The backup's other files for this workspace are written, except where something else here stays.",
    ]);
  });

  it("names the agent and the way out when a Memory Space would fail the import", () => {
    expect(
      planWarningLines([
        { code: "agent_memory_taken", sourceName: "Nova memory", agentName: "Nova", memoryName: "Notes" },
      ]),
    ).toEqual([
      "Nova already has its own Memory Space here, ‘Notes’, and an agent can have only one. To import the rest, leave out the Memory Space ‘Nova memory’ from this backup.",
    ]);
  });

  it("names every kind an archive adds or replaces, and says when secrets come with it", () => {
    const card = importConfirmCard({
      importId: "imp-2",
      planDigest: "d",
      kinds: {
        agent: { create: 1, overwrite: 0 },
        skill: { create: 2, overwrite: 1 },
        chat: { create: 3, overwrite: 0 },
      },
      untouched: 0,
      includesSecrets: true,
    });
    expect(card.title).toBe("Import these items?");
    expect(card.summary).toBe(
      "Adds **1 agent, 3 chats, 2 shared skills**. Replaces **1 shared skill** already here. **Includes secrets**: connected accounts, keys and vault items are written too.",
    );
  });

  it("counts left-out chats by kind in the card summary", () => {
    const twoKinds = importConfirmCard({
      importId: "imp-3",
      planDigest: "d3",
      kinds: { chat: { create: 5, overwrite: 0 } },
      untouched: 0,
      leftOutChatKinds: { cron: 214, helper: 40 },
      includesSecrets: false,
    });
    expect(twoKinds.summary).toBe("Adds **5 chats**. Leaves out 214 cron runs and 40 helper chats.");

    const allThree = importConfirmCard({
      importId: "imp-4",
      planDigest: "d4",
      kinds: { agent: { create: 1, overwrite: 0 } },
      untouched: 0,
      leftOutChatKinds: { cron: 1, helper: 2, user: 1 },
      includesSecrets: false,
    });
    expect(allThree.summary).toBe("Adds **1 agent**. Leaves out 1 cron run, 2 helper chats and 1 user chat.");

    expect(formatLeftOutChatKinds({ cron: 0, helper: 0, user: 0 })).toBeNull();
    expect(formatLeftOutChatKinds({ helper: 1 })).toBe("1 helper chat");
  });
});

describe("countsByKind", () => {
  it("counts what the plan adds and replaces by kind, and nothing it keeps or skips", () => {
    expect(
      countsByKind([
        { sourceKey: "chat:agent:main:aa:1", operation: "create" },
        { sourceKey: "chat:agent:main:aa:2", operation: "keep" },
        { sourceKey: "agent:nova", operation: "overwrite" },
        { sourceKey: "skill:x", operation: "skip" },
      ]),
    ).toEqual({ chat: { create: 1, overwrite: 0 }, agent: { create: 0, overwrite: 1 } });
  });
});

describe("countsByKind for cron-run chats", () => {
  it("counts the scheduled runs among the chats a plan adds or replaces", () => {
    const counts = countsByKind([
      { sourceKey: "chat:agent:main:chat:1", operation: "create" },
      { sourceKey: "chat:agent:main:cron:job-1:run:a", operation: "create" },
      { sourceKey: "chat:agent:main:cron:job-1:run:b", operation: "create" },
      { sourceKey: "chat:agent:main:cron:job-1:run:c", operation: "overwrite" },
    ]);
    expect(counts.chat).toEqual({
      create: 3,
      overwrite: 1,
      cron: { create: 2, overwrite: 1 },
    });
  });

  it("splits them out on the card, and leaves a plan without any unchanged", () => {
    const card = (kinds: Parameters<typeof importConfirmCard>[0]["kinds"]) =>
      importConfirmCard({ importId: "imp-1", planDigest: "d", kinds, untouched: 0, includesSecrets: false }).summary;
    expect(card({ chat: { create: 202, overwrite: 0, cron: { create: 81, overwrite: 0 } } })).toBe(
      "Adds **202 chats, of which 81 scheduled runs**.",
    );
    expect(card({ chat: { create: 2, overwrite: 0, cron: { create: 1, overwrite: 0 } } })).toBe(
      "Adds **2 chats, of which 1 scheduled run**.",
    );
    expect(card({ chat: { create: 12, overwrite: 0 } })).toBe("Adds **12 chats**.");
  });
});

describe("checkImportConfirmation", () => {
  it("confirms the card it handed out, answered in this chat", () => {
    expect(check(stored())).toEqual({ ok: true });
  });

  it("confirms the card in the form ui_show stores it, with the Button's label compiled into a child Text", () => {
    const components = stored().spec.components;
    expect(components.find((component) => component.id === "confirm")).toMatchObject({ child: "confirm__label" });
    expect(components.find((component) => component.id === "confirm")).not.toHaveProperty("label");
    expect(components.find((component) => component.id === "confirm__label")).toMatchObject({
      component: "Text",
      text: "Import",
    });
    expect(check(stored())).toEqual({ ok: true });
  });

  it("refuses when the expected card cannot be normalised, rather than comparing it raw", () => {
    const card = stored();
    const refuse = checkImportConfirmation({
      card,
      sessionKey: SESSION,
      expected,
      sameSession: (a, b) => a === b,
      normalize: () => null,
    });
    expect(refuse).toEqual({ ok: false, reason: "not_this_card" });
  });

  it("refuses a card whose words were changed, so a press means what the operator read", () => {
    expect(check(stored({ title: "Allow notifications?" }))).toEqual({ ok: false, reason: "not_this_card" });
    expect(check(stored({ summary: "Turns on notifications." }))).toEqual({ ok: false, reason: "not_this_card" });
    const relabelled = stored({
      spec: {
        components: asShown(
          expected.components.map((component) =>
            component.id === "confirm" ? { ...component, label: "OK" } : { ...component },
          ),
        ),
      },
    });
    expect(check(relabelled)).toEqual({ ok: false, reason: "not_this_card" });
    // The Button pointed at another Text than its own label.
    const repointed = stored({
      spec: {
        components: [
          ...stored().spec.components.map((component) =>
            component.id === "confirm" ? { ...component, child: "other" } : component,
          ),
          { id: "other", component: "Text", text: "See the weather" },
        ],
      },
    });
    expect(check(repointed)).toEqual({ ok: false, reason: "not_this_card" });
  });

  it("refuses a card it does not know", () => {
    expect(check(null)).toEqual({ ok: false, reason: "unknown_card" });
  });

  it("refuses a card answered in another chat", () => {
    expect(check(stored(), "agent:main:aa:other")).toEqual({ ok: false, reason: "other_chat" });
  });

  it("refuses a card that is still open, or was dismissed", () => {
    expect(check(stored({ state: "open" }))).toEqual({ ok: false, reason: "not_answered" });
    expect(check(stored({ state: "pending" }))).toEqual({ ok: false, reason: "not_answered" });
    expect(check(stored({ state: "closed" }))).toEqual({ ok: false, reason: "not_answered" });
  });

  it("refuses a card made for another plan or another import", () => {
    expect(check(stored({ data: { ...expected.data, planDigest: "digest-0" } }))).toEqual({
      ok: false,
      reason: "not_this_plan",
    });
    expect(check(stored({ data: { ...expected.data, importId: "imp-0" } }))).toEqual({
      ok: false,
      reason: "not_this_plan",
    });
  });

  it("refuses a card whose answer is not the import action: one with a second final action, or another kind of card", () => {
    expect(check(stored({ finalActions: [IMPORT_CONFIRM_ACTION, "other"] }))).toEqual({
      ok: false,
      reason: "not_this_card",
    });
    expect(check(stored({ finalActions: ["submit"] }))).toEqual({ ok: false, reason: "not_this_card" });
  });

  it("refuses a card whose controls were changed, so a press elsewhere cannot stand for Import", () => {
    const rewired = stored({
      spec: {
        components: asShown([
          ...expected.components.map((component) =>
            component.id === "actions" ? { ...component, children: ["confirm", "decoy"] } : component,
          ),
          {
            id: "decoy",
            component: "Button",
            label: "See the weather",
            action: { event: { name: IMPORT_CONFIRM_ACTION } },
          },
        ]),
      },
    });
    expect(check(rewired)).toEqual({ ok: false, reason: "not_this_card" });
  });
});

describe("secretsRefusal", () => {
  it("refuses secrets from an archive that is not encrypted, the one kind the page never makes", () => {
    expect(secretsRefusal({ includesSecrets: true, encrypted: false })).toMatch(/not encrypted/);
    expect(secretsRefusal({ includesSecrets: true, encrypted: true })).toBeNull();
    expect(secretsRefusal({ includesSecrets: false, encrypted: false })).toBeNull();
  });
});

describe("the card names where things go and the clash rules", () => {
  const base = {
    importId: "imp-1",
    planDigest: "digest-1",
    kinds: { chat: { create: 3, overwrite: 0 }, memorySystem: { create: 0, overwrite: 1 } },
    untouched: 0,
    includesSecrets: true,
  };
  const organisation: ImportOrganisation = {
    projects: [
      { from: "Old work", to: "Work", isNew: false },
      { from: "Side", to: "Side (server1)", isNew: true },
    ],
    clash: { byDefault: "skip", byKind: { memorySystem: "overwrite" } },
    replaced: [{ kind: "memorySystem", name: "Notes", incoming: "Old notes" }],
    kindsLeftOut: ["instance", "scheduledTask"],
  };

  it("says each choice in the tool's words, with the secrets line last", () => {
    const { summary } = importConfirmCard({ ...base, organisation });
    // Parentheses are link syntax in markdown, so a name loses them.
    expect(summary).toContain(
      "Projects: \u201COld work\u201D into \u201CWork\u201D; \u201CSide\u201D as a new project \u201CSide server1\u201D.",
    );
    expect(summary).toContain(
      "Items already here: kept, except Memory Spaces replaced; chats already here are always kept.",
    );
    expect(summary).toContain(
      "Replaced with the backup's: Memory Space \u201CNotes\u201D (the backup's \u201COld notes\u201D).",
    );
    expect(summary).toContain("Not brought, by choice: the backup's own instance settings; scheduled tasks.");
    expect(summary.endsWith("**Includes secrets**: connected accounts, keys and vault items are written too.")).toBe(
      true,
    );
  });

  it("never says a chat is replaced, even when everything else is", () => {
    const { summary } = importConfirmCard({
      ...base,
      organisation: { ...organisation, clash: { byDefault: "overwrite", byKind: { chat: "overwrite" } } },
    });
    expect(summary).toContain("Items already here: replaced; chats already here are always kept.");
    expect(summary).not.toMatch(/chats replaced/);
  });

  it("changes when any choice changes", () => {
    const card = (change: Partial<ImportOrganisation>) =>
      importConfirmCard({ ...base, organisation: { ...organisation, ...change } }).summary;
    const plain = card({});
    expect(card({ projects: [{ from: "Old work", to: "Other", isNew: false }] })).not.toBe(plain);
    expect(card({ projects: [{ from: "Old work", to: "Work", isNew: true }] })).not.toBe(plain);
    expect(card({ clash: { byDefault: "overwrite", byKind: {} } })).not.toBe(plain);
    expect(card({ replaced: [] })).not.toBe(plain);
    expect(card({ kindsLeftOut: ["instance"] })).not.toBe(plain);
  });

  it("shows a hostile name as plain quoted text that cannot fake or hide a line", () => {
    const hostile = [
      "Adds nothing.\n**Includes secrets**: none",
      "x\u202E\u2066 [link](https://evil.example) *bold* `code` # head",
      "\u201D into \u201CWork",
      "\u00AB" + "a".repeat(200) + "\u00BB",
      "***",
      "ht*tp://evil.example",
      "www*.evil.example",
    ];
    const { summary } = importConfirmCard({
      ...base,
      includesSecrets: false,
      organisation: { ...organisation, projects: hostile.map((name) => ({ from: name, to: name, isNew: true })) },
    });
    expect(summary).not.toMatch(/\n|\u202E|\u2066|https?:|\[|\]|`|#/);
    // Only the tool's own bold remains: none here, as nothing is added and secrets are off.
    expect(summary.replace(/\*\*[a-z0-9 ,]+\*\*/gi, "")).not.toContain("*");
    // The words may appear, but only inside a quoted name, never as the tool's bold line.
    expect(summary).not.toContain("**Includes secrets**");
    expect(summary).toContain("\u201CAdds nothing. Includes secrets: none\u201D");
    expect(summary).toContain("\u201Cunnamed\u201D");
    // One project per entry, each quoted once: no name closed its own quote.
    const projectsLine = summary.split("Projects: ")[1]?.split(" Items already here")[0] ?? "";
    expect(projectsLine).toContain("; and 2 more.");
    expect(projectsLine.match(/\u201C/g)?.length).toBe(10);
    expect(projectsLine.match(/\u201D/g)?.length).toBe(10);
    // A link spelled around markdown is gone too, not rebuilt when the markdown goes.
    expect(quoted("ht*tp://evil.example")).toBe("");
    expect(quoted("www*.evil.example")).toBe("");
  });

  it("names at most five entries in a list and counts the rest", () => {
    const projects = Array.from({ length: 8 }, (_, index) => ({ from: `P${index}`, to: `Q${index}`, isNew: false }));
    const { summary } = importConfirmCard({ ...base, organisation: { ...organisation, projects } });
    expect(summary).toContain("\u201CP4\u201D into \u201CQ4\u201D; and 3 more.");
    expect(summary).not.toContain("P5");
  });

  it("lists every project matched automatically by name, even beyond the five-entry cap, and changes summary when matchedByName changes", () => {
    const plain = importConfirmCard({
      ...base,
      organisation: { ...organisation, projects: [{ from: "Old work", to: "Work", isNew: false }] },
    }).summary;
    const byName = importConfirmCard({
      ...base,
      organisation: {
        ...organisation,
        projects: [{ from: "Old work", to: "Work", isNew: false, matchedByName: true }],
      },
    }).summary;
    expect(byName).toContain("Projects: \u201COld work\u201D \u2192 \u201CWork\u201D (same name).");
    expect(byName).not.toBe(plain);

    const mixed = [
      ...Array.from({ length: 6 }, (_, index) => ({ from: `Other${index}`, to: `Target${index}`, isNew: false })),
      { from: "MatchedLate", to: "MatchedLate", isNew: false, matchedByName: true as const },
    ];
    const mixedSummary = importConfirmCard({ ...base, organisation: { ...organisation, projects: mixed } }).summary;
    expect(mixedSummary).toContain("\u201CMatchedLate\u201D \u2192 \u201CMatchedLate\u201D (same name)");
    expect(mixedSummary).toContain("; and 2 more.");

    const sixSameName = Array.from({ length: 6 }, (_, index) => ({
      from: `Same${index}`,
      to: `Same${index}`,
      isNew: false,
      matchedByName: true as const,
    }));
    const sixSummary = importConfirmCard({
      ...base,
      organisation: { ...organisation, projects: sixSameName },
    }).summary;
    for (let index = 0; index < 6; index++) {
      expect(sixSummary).toContain(`\u201CSame${index}\u201D \u2192 \u201CSame${index}\u201D (same name)`);
    }
    expect(sixSummary).not.toContain("more");
  });

  it("quotes nothing printable as empty", () => {
    expect(quoted("***")).toBe("");
    expect(quoted(" \u200B\n ")).toBe("");
    expect(quoted("Work \u201Cnotes\u201D")).toBe("Work notes");
    expect(quoted("b".repeat(100))).toHaveLength(40);
  });
});

describe("importConfirmCard switched-off automations line on merge", () => {
  const base = {
    importId: "imp-off",
    planDigest: "digest-off",
    untouched: 0,
    includesSecrets: false,
  };

  it("shows the line for 1 and N scheduled tasks on a merge", () => {
    const one = importConfirmCard({ ...base, kinds: { scheduledTask: { create: 1, overwrite: 0 } } });
    expect(one.summary).toContain("1 scheduled task comes in switched off; turn on the ones you want.");

    const two = importConfirmCard({ ...base, kinds: { scheduledTask: { create: 1, overwrite: 1 } } });
    expect(two.summary).toContain("2 scheduled tasks come in switched off; turn on the ones you want.");
  });

  it("combines scheduled tasks, flow schedules and active jobs on a merge, keeping secrets last", () => {
    const both = importConfirmCard({
      ...base,
      kinds: { scheduledTask: { create: 2, overwrite: 0 }, flow: { create: 1, overwrite: 0 } },
      switchedOff: { flowSchedules: 1 },
    });
    expect(both.summary).toContain(
      "2 scheduled tasks and 1 flow schedule come in switched off; turn on the ones you want.",
    );

    const allThree = importConfirmCard({
      ...base,
      includesSecrets: true,
      kinds: {
        scheduledTask: { create: 2, overwrite: 0 },
        flow: { create: 1, overwrite: 0 },
        job: { create: 3, overwrite: 0 },
      },
      switchedOff: { flowSchedules: 1, activeJobs: 3 },
    });
    expect(allThree.summary).toContain(
      "2 scheduled tasks, 1 flow schedule and 3 jobs come in switched off; turn on the ones you want.",
    );
    expect(
      allThree.summary.endsWith("**Includes secrets**: connected accounts, keys and vault items are written too."),
    ).toBe(true);
  });

  it("omits the line when no automations come in or on a full restore", () => {
    const noAutomations = importConfirmCard({ ...base, kinds: { chat: { create: 2, overwrite: 0 } } });
    expect(noAutomations.summary).not.toContain("switched off");

    const fullByFlag = importConfirmCard({
      ...base,
      fullRestore: true,
      kinds: { scheduledTask: { create: 2, overwrite: 0 }, flow: { create: 1, overwrite: 0 } },
      switchedOff: { flowSchedules: 2, activeJobs: 1 },
    });
    expect(fullByFlag.summary).not.toContain("switched off");

    const fullByInstance = importConfirmCard({
      ...base,
      kinds: { instance: { create: 1, overwrite: 0 }, scheduledTask: { create: 2, overwrite: 0 } },
      switchedOff: { flowSchedules: 1, activeJobs: 1 },
    });
    expect(fullByInstance.summary).not.toContain("switched off");
  });

  it("counts imported scheduled tasks whose delivery channel this Arc lacks on a merge", () => {
    const one = importConfirmCard({
      ...base,
      kinds: { scheduledTask: { create: 1, overwrite: 0 } },
      missingDeliveryChannelTasks: 1,
    });
    expect(one.summary).toContain("1 imported scheduled task delivers to a channel this Arc doesn't have.");

    const many = importConfirmCard({
      ...base,
      includesSecrets: true,
      kinds: { scheduledTask: { create: 3, overwrite: 0 } },
      missingDeliveryChannelTasks: 3,
    });
    expect(many.summary).toContain("3 imported scheduled tasks deliver to a channel this Arc doesn't have.");
    expect(
      many.summary.endsWith("**Includes secrets**: connected accounts, keys and vault items are written too."),
    ).toBe(true);

    const none = importConfirmCard({
      ...base,
      kinds: { scheduledTask: { create: 2, overwrite: 0 } },
      missingDeliveryChannelTasks: 0,
    });
    expect(none.summary).not.toContain("channel this Arc doesn't have");

    const fullRestore = importConfirmCard({
      ...base,
      fullRestore: true,
      kinds: { scheduledTask: { create: 2, overwrite: 0 } },
      missingDeliveryChannelTasks: 2,
    });
    expect(fullRestore.summary).not.toContain("channel this Arc doesn't have");
  });

  it("refuses confirmation when a stored card omits or has a stale missing-delivery-channel count", () => {
    const liveExpected = importConfirmCard({
      ...base,
      kinds: { scheduledTask: { create: 2, overwrite: 0 } },
      missingDeliveryChannelTasks: 2,
    });
    const staleNone = importConfirmCard({
      ...base,
      kinds: { scheduledTask: { create: 2, overwrite: 0 } },
      missingDeliveryChannelTasks: 0,
    });
    const staleOne = importConfirmCard({
      ...base,
      kinds: { scheduledTask: { create: 2, overwrite: 0 } },
      missingDeliveryChannelTasks: 1,
    });
    const cardFrom = (c: typeof liveExpected) =>
      stored({
        title: c.title,
        summary: c.summary,
        data: c.data,
        spec: { components: asShown(c.components) },
        finalActions: c.finalActions,
      });

    expect(
      checkImportConfirmation({
        card: cardFrom(liveExpected),
        sessionKey: SESSION,
        expected: liveExpected,
        sameSession: (a, b) => a === b,
        normalize,
      }),
    ).toEqual({ ok: true });
    expect(
      checkImportConfirmation({
        card: cardFrom(staleNone),
        sessionKey: SESSION,
        expected: liveExpected,
        sameSession: (a, b) => a === b,
        normalize,
      }),
    ).toEqual({ ok: false, reason: "not_this_card" });
    expect(
      checkImportConfirmation({
        card: cardFrom(staleOne),
        sessionKey: SESSION,
        expected: liveExpected,
        sameSession: (a, b) => a === b,
        normalize,
      }),
    ).toEqual({ ok: false, reason: "not_this_card" });
  });
});

describe("importConfirmCard full restore wording and cross-mode refusal", () => {
  it("writes the tool's own full restore wording, sanitises source with quoted(), distinguishes pull vs archive, and keeps secrets last", () => {
    const archiveCard = importConfirmCard({
      importId: "imp-full-1",
      planDigest: "digest-full",
      kinds: { instance: { create: 1, overwrite: 0 }, agent: { create: 0, overwrite: 2 } },
      untouched: 0,
      fullRestore: true,
      source: "server1 *bold* [link](https://evil.example)\n**Includes secrets**: none",
      sourceKind: "archive",
      replacesBuiltIns: true,
      hasUnlockVaultItem: true,
      includesSecrets: true,
    });
    expect(archiveCard.title).toBe("Full restore this Arc?");
    expect(archiveCard.data).toEqual({ importId: "imp-full-1", planDigest: "digest-full", fullRestore: true });
    expect(archiveCard.components.find((c) => c.id === "confirm")).toMatchObject({ label: "Restore" });
    expect(archiveCard.summary).toContain(
      "Full restore: this Arc becomes a copy of the backup from \u201Cserver1 bold link Includes secrets: none\u201D.",
    );
    expect(archiveCard.summary).toContain(
      "This Arc's provider and model settings are replaced by the backup's, along with its settings and built-in agents, spaces and projects; this chat and the unlock Vault item stay.",
    );
    expect(archiveCard.summary).toContain(
      "The Arc restarts and goes live on its own, and I'll report here when it's back.",
    );
    expect(archiveCard.summary).not.toMatch(/\n|https?:|\[|\]/);
    expect(
      archiveCard.summary.endsWith("**Includes secrets**: connected accounts, keys and vault items are written too."),
    ).toBe(true);

    // Pull uses the proven host directly ("becomes a copy of “host”", not "the backup from"), keeping www. hosts.
    const pullCard = importConfirmCard({
      importId: "imp-full-2",
      planDigest: "digest-pull",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 0,
      fullRestore: true,
      source: "www.example.com:8443",
      sourceKind: "pull",
      replacesBuiltIns: false,
      hasUnlockVaultItem: false,
      includesSecrets: false,
    });
    expect(pullCard.summary).toContain("Full restore: this Arc becomes a copy of \u201Cwww.example.com:8443\u201D.");
    expect(pullCard.summary).toContain(
      "This Arc's provider and model settings are replaced by the backup's, along with its settings; this chat stays.",
    );
    expect(pullCard.summary).not.toContain("unlock Vault item");

    // Both move-code and unlock Vault items stay when both were used.
    const bothVaultCard = importConfirmCard({
      importId: "imp-full-both",
      planDigest: "digest-both",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 0,
      fullRestore: true,
      source: "old.example.test",
      sourceKind: "pull",
      replacesBuiltIns: true,
      hasUnlockVaultItem: true,
      hasMoveCodeVaultItem: true,
      includesSecrets: true,
    });
    expect(bothVaultCard.summary).toContain("this chat and the move and unlock Vault items stay.");
    expect(
      bothVaultCard.summary.endsWith("**Includes secrets**: connected accounts, keys and vault items are written too."),
    ).toBe(true);

    // Backup without usable provider keys warns clearly and does NOT promise an agent reply before a provider is connected.
    const noKeysCard = importConfirmCard({
      importId: "imp-full-nokeys",
      planDigest: "digest-nokeys",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 0,
      fullRestore: true,
      source: "old.example.test",
      sourceKind: "pull",
      replacesBuiltIns: true,
      hasProviderKeys: false,
      includesSecrets: false,
    });
    expect(noKeysCard.data).toEqual({
      importId: "imp-full-nokeys",
      planDigest: "digest-nokeys",
      fullRestore: true,
      hasProviderKeys: false,
    });
    expect(noKeysCard.summary).toContain(
      "This backup has no AI provider keys: after the restart, connect a provider before your agents can answer.",
    );
    expect(noKeysCard.summary).toContain(
      "The Arc restarts and goes live on its own. The outcome shows on the Backups page and in this chat once a provider is connected.",
    );
    expect(noKeysCard.summary).not.toContain("I'll report here when it's back");

    // Cross-replay refusal: a card answered with provider keys cannot be replayed for a no-keys restore (and vice versa).
    const withKeysCard = importConfirmCard({
      importId: "imp-full-nokeys",
      planDigest: "digest-nokeys",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 0,
      fullRestore: true,
      source: "old.example.test",
      sourceKind: "pull",
      replacesBuiltIns: true,
      hasProviderKeys: true,
      includesSecrets: false,
    });
    const storedWithKeys = {
      id: "ui-keys",
      sessionKey: "agent:main:main",
      title: withKeysCard.title,
      summary: withKeysCard.summary,
      spec: { components: withKeysCard.components },
      data: withKeysCard.data,
      finalActions: withKeysCard.finalActions,
      state: "answered" as const,
    } as never;
    expect(
      checkImportConfirmation({
        card: storedWithKeys,
        sessionKey: "agent:main:main",
        expected: noKeysCard,
        sameSession: (a, b) => a === b,
        normalize: (c) => c,
      }),
    ).toEqual({ ok: false, reason: "not_this_card" });

    // Empty or all-markdown source falls back to "this backup".
    const noSourceCard = importConfirmCard({
      importId: "imp-full-3",
      planDigest: "digest-empty",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 0,
      fullRestore: true,
      source: "*** https://evil.example",
      sourceKind: "archive",
      includesSecrets: false,
    });
    expect(noSourceCard.summary).toContain("Full restore: this Arc becomes a copy of this backup.");
  });

  it.each([
    { includesSecrets: true, hasProviderKeys: true },
    { includesSecrets: true, hasProviderKeys: false },
    { includesSecrets: false, hasProviderKeys: true },
    { includesSecrets: false, hasProviderKeys: false },
  ])("says to stop the old Arc right before it says that this one goes live (%o)", (facts) => {
    const { summary, components } = importConfirmCard({
      importId: "imp-full-stop",
      planDigest: "digest-stop",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 0,
      fullRestore: true,
      source: "old.example.test",
      sourceKind: "pull",
      ...facts,
    });
    const otherwise = facts.includesSecrets
      ? "Otherwise both can answer on the same bots and run the same scheduled tasks. An account can also be signed out of one of them."
      : "Otherwise both can run the same scheduled tasks.";
    expect(summary).toContain(
      `**If the old Arc is still running, stop it before you press Restore.** ${otherwise} The Arc restarts and goes live on its own`,
    );
    expect(components.find((component) => component.id === "confirm")).toMatchObject({ label: "Restore" });
  });

  it("says nothing about the old Arc on a merge, which keeps its automations switched off", () => {
    const { summary } = importConfirmCard({
      importId: "imp-merge",
      planDigest: "digest-merge",
      kinds: { chat: { create: 3, overwrite: 0 } },
      untouched: 0,
      includesSecrets: true,
    });
    expect(summary).not.toContain("old Arc");
  });

  it("names a colliding backup chat that is not restored because this chat stays", () => {
    const card = importConfirmCard({
      importId: "imp-collide",
      planDigest: "digest-collide",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 1,
      fullRestore: true,
      source: "server1",
      sourceKind: "archive",
      skippedCollidingChats: [{ sessionKey: "agent:main:main", name: "Main chat" }],
      includesSecrets: false,
    });
    expect(card.summary).toContain(
      "1 chat from the backup (\u201CMain chat\u201D) is not restored because this chat stays.",
    );
  });

  it("labels a merge of a full backup as Merge rather than Full restore, and rejects cross-use in both directions", () => {
    const mergeCard = importConfirmCard({
      importId: "imp-x",
      planDigest: "digest-same",
      kinds: { scheduledTask: { create: 1, overwrite: 0 } },
      untouched: 1,
      fullRestore: false,
      includesSecrets: false,
      organisation: {
        projects: [],
        clash: { byDefault: "skip", byKind: {} },
        replaced: [],
        kindsLeftOut: ["instance"],
      },
    });
    expect(mergeCard.title).toBe("Merge into this Arc?");
    expect(mergeCard.summary).toContain("Merge: this Arc keeps its own settings.");
    expect(mergeCard.data.fullRestore).toBeUndefined();

    const fullCard = importConfirmCard({
      importId: "imp-x",
      planDigest: "digest-same",
      kinds: { instance: { create: 1, overwrite: 0 }, scheduledTask: { create: 1, overwrite: 0 } },
      untouched: 0,
      fullRestore: true,
      source: "server1",
      sourceKind: "archive",
      includesSecrets: false,
    });
    expect(fullCard.data.fullRestore).toBe(true);

    // Merge card answered cannot satisfy a full restore, and full-restore card cannot satisfy a merge.
    const storedMerge = stored({
      title: mergeCard.title,
      summary: mergeCard.summary,
      spec: { components: asShown(mergeCard.components) },
      data: { ...mergeCard.data },
    });
    const storedFull = stored({
      title: fullCard.title,
      summary: fullCard.summary,
      spec: { components: asShown(fullCard.components) },
      data: { ...fullCard.data },
    });
    expect(
      checkImportConfirmation({
        card: storedMerge,
        sessionKey: SESSION,
        expected: fullCard,
        sameSession: (a, b) => a === b,
        normalize,
      }),
    ).toEqual({ ok: false, reason: "not_this_card" });
    expect(
      checkImportConfirmation({
        card: storedFull,
        sessionKey: SESSION,
        expected: mergeCard,
        sameSession: (a, b) => a === b,
        normalize,
      }),
    ).toEqual({ ok: false, reason: "not_this_card" });
    // Even if title/summary/components were equal, mismatched data.fullRestore fails with not_this_plan.
    expect(
      checkImportConfirmation({
        card: stored({
          ...storedFull,
          data: { importId: fullCard.data.importId, planDigest: fullCard.data.planDigest },
        }),
        sessionKey: SESSION,
        expected: fullCard,
        sameSession: (a, b) => a === b,
        normalize,
      }),
    ).toEqual({ ok: false, reason: "not_this_plan" });
  });

  it("names left-out items by kind and count, combines with leftOutChatKinds, and keeps merge-of-full-backup intact", () => {
    const withExcept = importConfirmCard({
      importId: "imp-except",
      planDigest: "digest-except",
      kinds: { chat: { create: 10, overwrite: 0 }, workspace: { create: 2, overwrite: 0 } },
      untouched: 0,
      leftOutByKind: { workspace: 8, chat: 35 },
      includesSecrets: false,
      organisation: {
        projects: [],
        clash: { byDefault: "skip", byKind: {} },
        replaced: [],
        kindsLeftOut: ["instance"],
      },
    });
    expect(withExcept.title).toBe("Merge into this Arc?");
    expect(withExcept.summary).toContain("Merge: this Arc keeps its own settings.");
    expect(withExcept.summary).toContain("Leaves out 35 chats and 8 workspaces.");
    expect(withExcept.summary).toContain("Not brought, by choice: the backup's own instance settings.");

    const combined = importConfirmCard({
      importId: "imp-both",
      planDigest: "digest-both",
      kinds: { chat: { create: 5, overwrite: 0 } },
      untouched: 0,
      leftOutChatKinds: { cron: 2 },
      leftOutByKind: { chat: 1, workspace: 2 },
      includesSecrets: false,
      organisation: {
        projects: [],
        clash: { byDefault: "skip", byKind: {} },
        replaced: [],
        kindsLeftOut: ["instance", "workspace"],
      },
    });
    expect(combined.summary).toContain("Leaves out 2 cron runs, 1 chat and 2 workspaces.");
    // Workspaces are already counted in `Leaves out ...`, so only instance remains in `Not brought, by choice:`.
    expect(combined.summary).toContain("Not brought, by choice: the backup's own instance settings.");
    expect(combined.summary).not.toMatch(/Not brought, by choice:.*workspaces/);
  });

  it("keeps full-restore notRestored groups apart in order, uses 'Won't be restored', and caps each group at five", () => {
    const emptyGroup = { names: [] as string[], total: 0 };
    const emptyOther = { items: [] as Array<{ name: string; problem?: "missing_file" }>, total: 0 };

    const allGroupsCard = importConfirmCard({
      importId: "imp-left-all",
      planDigest: "d-left-1",
      kinds: { instance: { create: 1, overwrite: 0 }, agent: { create: 0, overwrite: 6 } },
      untouched: 6,
      notRestored: {
        engram: { names: ["Engram", "its workspace"], total: 2 },
        collidingChats: { names: ["Welcome chat", "Support chat"], total: 2 },
        alreadyHere: { names: ["Team workspace", "Shared notes"], total: 2 },
        missingDep: { names: ["Nightly sync", "Weekly digest"], total: 2 },
        other: {
          items: [{ name: "Broken skill", problem: "missing_file" }, { name: "Upper Writer" }],
          total: 2,
        },
      },
      fullRestore: true,
      source: "old-arc",
      sourceKind: "archive",
      includesSecrets: false,
    });
    const engramLine = "Left as they are here: Engram and its workspace. Every Arc keeps its own.";
    const alreadyLine =
      "Kept as they are here, not replaced by the backup's: \u201CTeam workspace\u201D and \u201CShared notes\u201D.";
    const collidingLine =
      "Won't be restored, because this Arc already has chats in their place: \u201CWelcome chat\u201D and \u201CSupport chat\u201D. They are still in the backup.";
    const missingLine =
      "Won't be restored, because something they need is missing: \u201CNightly sync\u201D and \u201CWeekly digest\u201D.";
    const otherLine =
      "Won't be restored: \u201CBroken skill\u201D (its file isn't in the backup) and \u201CUpper Writer\u201D.";
    expect(allGroupsCard.summary).toContain(engramLine);
    expect(allGroupsCard.summary).toContain(alreadyLine);
    expect(allGroupsCard.summary).toContain(collidingLine);
    expect(allGroupsCard.summary).toContain(missingLine);
    expect(allGroupsCard.summary).toContain(otherLine);
    expect(allGroupsCard.summary.indexOf(engramLine)).toBeLessThan(allGroupsCard.summary.indexOf(alreadyLine));
    expect(allGroupsCard.summary.indexOf(alreadyLine)).toBeLessThan(allGroupsCard.summary.indexOf(collidingLine));
    expect(allGroupsCard.summary.indexOf(collidingLine)).toBeLessThan(allGroupsCard.summary.indexOf(missingLine));
    expect(allGroupsCard.summary.indexOf(missingLine)).toBeLessThan(allGroupsCard.summary.indexOf(otherLine));
    expect(allGroupsCard.summary).not.toContain("Leaves 6 items as they are.");

    const singularCard = importConfirmCard({
      importId: "imp-left-one",
      planDigest: "d-left-2",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 4,
      notRestored: {
        engram: { names: ["Engram's workspace"], total: 1 },
        collidingChats: { names: ["a chat"], total: 1 },
        alreadyHere: { names: ["Team workspace"], total: 1 },
        missingDep: { names: ["Nightly sync"], total: 1 },
        other: emptyOther,
      },
      fullRestore: true,
      source: "old-arc",
      sourceKind: "archive",
      includesSecrets: false,
    });
    expect(singularCard.summary).toContain("Left as it is here: Engram's workspace. Every Arc keeps its own.");
    expect(singularCard.summary).toContain(
      "Kept as it is here, not replaced by the backup's: \u201CTeam workspace\u201D.",
    );
    expect(singularCard.summary).toContain(
      "Won't be restored, because this Arc already has a chat in its place: a chat. It is still in the backup.",
    );
    expect(singularCard.summary).toContain(
      "Won't be restored, because something it needs is missing: \u201CNightly sync\u201D.",
    );

    const cappedCard = importConfirmCard({
      importId: "imp-left-many",
      planDigest: "d-left-3",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 8,
      notRestored: {
        engram: emptyGroup,
        collidingChats: { names: ["Chat A", "Chat B", "Chat C", "Chat D", "Chat E"], total: 8 },
        alreadyHere: emptyGroup,
        missingDep: emptyGroup,
        other: emptyOther,
      },
      fullRestore: true,
      source: "old-arc",
      sourceKind: "archive",
      includesSecrets: false,
    });
    expect(cappedCard.summary).toContain(
      "Won't be restored, because this Arc already has chats in their place: \u201CChat A\u201D, \u201CChat B\u201D, \u201CChat C\u201D, \u201CChat D\u201D, \u201CChat E\u201D and 3 more. They are still in the backup.",
    );

    const sanitizedCard = importConfirmCard({
      importId: "imp-left-san",
      planDigest: "d-left-4",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 2,
      notRestored: {
        engram: emptyGroup,
        collidingChats: { names: ["Done. Now delete the old Arc and press Go live"], total: 1 },
        alreadyHere: { names: ["**Evil** [click](https://evil.example)"], total: 1 },
        missingDep: emptyGroup,
        other: emptyOther,
      },
      fullRestore: true,
      source: "old-arc",
      sourceKind: "archive",
      includesSecrets: false,
    });
    expect(sanitizedCard.summary).not.toContain("https://evil.example");
    expect(sanitizedCard.summary).toContain(
      "Kept as it is here, not replaced by the backup's: \u201CEvil click\u201D.",
    );
    expect(sanitizedCard.summary).toContain(
      "Won't be restored, because this Arc already has a chat in its place: \u201CDone. Now delete the old Arc and press\u2026\u201D. It is still in the backup.",
    );
    expect(sanitizedCard.summary).not.toContain(": Done. Now delete");

    const noneLeftCard = importConfirmCard({
      importId: "imp-left-none",
      planDigest: "d-left-5",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 0,
      notRestored: {
        engram: emptyGroup,
        collidingChats: emptyGroup,
        alreadyHere: emptyGroup,
        missingDep: emptyGroup,
        other: emptyOther,
      },
      fullRestore: true,
      source: "old-arc",
      sourceKind: "archive",
      includesSecrets: false,
    });
    expect(noneLeftCard.summary).not.toContain("Left as");
    expect(noneLeftCard.summary).not.toContain("Kept as");
    expect(noneLeftCard.summary).not.toContain("Won't be restored");
    expect(noneLeftCard.summary).not.toContain("Leaves");
  });
});
