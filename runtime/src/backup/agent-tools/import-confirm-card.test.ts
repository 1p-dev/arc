import { describe, expect, it } from "vitest";
import { validateCardStructure } from "../../canon/a2ui-chat-catalogue.mjs";
import type { CardRecord } from "../../ui-cards/types.js";
import {
  checkImportConfirmation,
  countsByKind,
  formatLeftOutChatKinds,
  importConfirmCard,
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
      { from: "Side", to: "Side (host.example.com)", isNew: true },
    ],
    clash: { byDefault: "skip", byKind: { memorySystem: "overwrite" } },
    replaced: [{ kind: "memorySystem", name: "Notes", incoming: "Old notes" }],
    kindsLeftOut: ["instance", "scheduledTask"],
  };

  it("says each choice in the tool's words, with the secrets line last", () => {
    const { summary } = importConfirmCard({ ...base, organisation });
    // Parentheses are link syntax in markdown, so a name loses them.
    expect(summary).toContain(
      "Projects: \u201COld work\u201D into \u201CWork\u201D; \u201CSide\u201D as a new project \u201CSide host.example.com\u201D.",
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
});
