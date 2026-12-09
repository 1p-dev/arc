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
      source: "host.example.com *bold* [link](https://evil.example)\n**Includes secrets**: none",
      sourceKind: "archive",
      replacesBuiltIns: true,
      hasUnlockVaultItem: true,
      includesSecrets: true,
    });
    expect(archiveCard.title).toBe("Full restore this Arc?");
    expect(archiveCard.data).toEqual({ importId: "imp-full-1", planDigest: "digest-full", fullRestore: true });
    expect(archiveCard.components.find((c) => c.id === "confirm")).toMatchObject({ label: "Restore" });
    expect(archiveCard.summary).toContain(
      "Full restore: this Arc becomes a copy of the backup from \u201Chost.example.com bold link Includes secrets: none\u201D.",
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

  it("names a colliding backup chat that is not restored because this chat stays", () => {
    const card = importConfirmCard({
      importId: "imp-collide",
      planDigest: "digest-collide",
      kinds: { instance: { create: 1, overwrite: 0 } },
      untouched: 1,
      fullRestore: true,
      source: "host.example.com",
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
      source: "host.example.com",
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
});
