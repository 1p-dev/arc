/**
 * Ranked context_search candidates (planning/context-search-ranking, "Candidate
 * text per kind"): one builder per kind, the drops (decision 11), duplicate
 * merging (decision 12) and the budget (decision 10). Pure; no mocks.
 */
import { describe, expect, it } from "vitest";
import { SKILL_DESCRIPTION_MAX_CHARS } from "../agents/skills/skill-description-limit.js";
import { chatRowSpeaker } from "../sessions/chat-row-speaker.js";
import {
  applyCatalogueGates,
  buildCandidates,
  candidateLabel,
  cleanCandidateText,
  formatCandidateDate,
  hasExactName,
  hasExactPhrase,
  prioritiseNameMatches,
  type Candidate,
  type CandidateRoots,
} from "./context-search-candidates.js";
import { buildFts5RankFacts } from "./context-search-providers.js";
import { RANKED_BUCKETS, RANKED_SPARE_SHARE, RANKED_TOTAL_BUDGET, rankedSourceCap } from "./context-search-rankers.js";
import type { UnifiedResult } from "./context-search-shared.js";
import { fillBucketBudget, mergeDuplicateCandidates, mergeQueryAngles } from "./sources/merge.js";
import type { SourceBucket } from "./sources/types.js";

const ROOTS: CandidateRoots = {
  foldRoots: new Map([
    ["player-one-docs", "/data/workspaces/docs"],
    ["team-notes", "/data/memory/team-notes"],
  ]),
  workspaceRoots: new Map([["ws-1", "/data/workspaces/docs"]]),
};

const CHAT = "agent:main:aa:6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10";

function hit(overrides: Partial<UnifiedResult>): UnifiedResult {
  return { provider: "fts5", path: "x", snippet: "", ...overrides };
}

function only(results: UnifiedResult[]) {
  const built = buildCandidates(results, ROOTS);
  expect(built.candidates.length + built.unjudgeable.length).toBeLessThanOrEqual(1);
  return built;
}

function one(result: UnifiedResult): Candidate {
  const { candidates } = only([result]);
  expect(candidates).toHaveLength(1);
  return candidates[0];
}

function dropped(result: UnifiedResult) {
  const built = only([result]);
  expect(built.candidates).toEqual([]);
  expect(built.unjudgeable).toHaveLength(1);
  return built.unjudgeable[0];
}

/** A full-text hit as searchFts5 maps it: the rendered path and snippet raw
 *  mode prints, and the rank facts from the index's own fields. */
function fts(
  docType: string,
  raw: Record<string, unknown>,
  path: string,
  snippet: string,
  session?: Omit<NonNullable<UnifiedResult["session"]>, "speaker">,
) {
  return hit({
    provider: "fts5",
    type: docType,
    path,
    snippet,
    rank: buildFts5RankFacts(raw, docType),
    // The full-text provider names the speaker of every chat row it admits
    // (`chat-hit-access.ts`); these rows are ordinary chats.
    ...(session
      ? {
          session: {
            ...session,
            // As index v5 records a row with no provenance naming anybody (review of A3, S4).
            speaker: chatRowSpeaker({
              sessionKey: session.sessionKey,
              docType,
              role: session.role,
              publicChat: false,
              indexedKind: session.role === "user" ? "operator" : undefined,
            }),
          },
        }
      : {}),
  });
}

describe("an exact phrase (#855)", () => {
  const file = (text: string, extra: Partial<Candidate> = {}): Candidate => ({
    kind: "file",
    id: "/ws/testing/notes.md",
    label: "notes",
    text,
    source: "fts5",
    sources: ["fts5"],
    budgetSource: "fts5",
    ...extra,
  });

  it("is the search's words, in order and next to each other, whatever the case and punctuation between them", () => {
    const planted = file("testing/notes.md: The line reads: Quartz-meadow ferries, drift softly.");
    expect(hasExactPhrase(planted, ["quartz meadow ferries drift softly"])).toBe(true);
    expect(hasExactPhrase(planted, [undefined, "ferries drift softly"])).toBe(true);
    // The same words, not next to each other, or out of order.
    expect(
      hasExactPhrase(file("quartz meadow and the ferries drift softly"), ["quartz meadow ferries drift softly"]),
    ).toBe(false);
    expect(hasExactPhrase(planted, ["softly drift ferries"])).toBe(false);
  });

  it("reads letters and digits in any script", () => {
    expect(hasExactPhrase(file("Die Fähre über den Fluss, Baujahr 1998."), ["fähre über den fluss"])).toBe(true);
    expect(hasExactPhrase(file("Die Fahre uber den Fluss."), ["fähre über den"])).toBe(false);
  });

  it("is found in the title or the path as well as the matched text", () => {
    expect(hasExactPhrase(file("nothing here", { label: "Quartz meadow ferries" }), ["quartz meadow ferries"])).toBe(
      true,
    );
    expect(
      hasExactPhrase(file("nothing here", { id: "/ws/testing/quartz-meadow-ferries.md" }), ["quartz meadow ferries"]),
    ).toBe(true);
  });

  it("is not a passing mention inside a URL, domain name, file path or code identifier", () => {
    // "tell me about generation one": fold.md's only mention was its domain.
    expect(
      hasExactPhrase(file("Fold is served at https://host.example.com/api for search."), ["fold generation one"]),
    ).toBe(false);
    expect(hasExactPhrase(file("See src/fold_generation_one/index.ts."), ["fold generation one"])).toBe(false);
    expect(hasExactPhrase(file("Fold, Generation One's search, builds the index."), ["fold generation one"])).toBe(
      true,
    );
  });

  it("needs at least three words: one or two words are not a phrase (#868)", () => {
    expect(hasExactPhrase(file("the quartz file"), ["quartz"])).toBe(false);
    // Keywords "writing-style" forced in every note that says "writing style".
    expect(hasExactPhrase(file("Notes on writing style for Frank."), ["writing-style"])).toBe(false);
    expect(hasExactPhrase(file("bindings: british-writing-style"), ["writing-style"])).toBe(false);
    // One-character words do not count, as in the name rule.
    expect(hasExactPhrase(file("a quartz file"), ["a quartz file"])).toBe(false);
    expect(hasExactPhrase(file("the quartz meadow file"), ["quartz meadow file"])).toBe(true);
  });
});

describe("an exact name (#868)", () => {
  const skill = (id: string, kind: Candidate["kind"] = "skill"): Candidate => ({
    kind,
    id,
    label: "label",
    text: `${id}: text`,
    source: "skills",
    sources: ["skills"],
    budgetSource: "skills",
    names: [id],
  });

  it("is a skill, tool or flow name the caller's search text gives whole, however it is joined", () => {
    expect(hasExactName(skill("writing-style"), ["writing-style clear concise voice writing"])).toBe(true);
    expect(
      hasExactName(skill("writing-style"), [undefined, "Find the writing style skill used for clear answers."]),
    ).toBe(true);
    expect(hasExactName(skill("telegram_send", "tool"), ["send it with telegram_send"])).toBe(true);
    expect(hasExactName(skill("voice-inbox", "flow"), ["run the voice inbox flow"])).toBe(true);
  });

  it("is the whole name, in order", () => {
    expect(hasExactName(skill("british-writing-style"), ["writing-style"])).toBe(false);
    expect(hasExactName(skill("writing-style"), ["style writing"])).toBe(false);
  });

  it("needs a name of two words or one with a separator: a one-word name is too common", () => {
    expect(hasExactName(skill("transcribe", "tool"), ["transcribe the note"])).toBe(false);
    expect(hasExactName(skill("gpt-5", "tool"), ["switch to gpt 5"])).toBe(true);
  });

  it("is for the kinds that have names: a file or note matches by phrase instead", () => {
    expect(hasExactName({ ...skill("voice-notes", "file"), id: "/ws/voice-notes.md" }, ["voice notes"])).toBe(false);
  });
});

describe("cleanCandidateText", () => {
  it("removes highlights, comments, attachment manifests and locator fields", () => {
    expect(
      cleanCandidateText(
        'can we <mark>setup</mark> telegram <!-- clientId:abc --> <chat-attachments>[{"path":"a.ogg"}]</chat-attachments> aroundEntry=e-1 seq=3 [message_id: 991]\n\n  please',
      ),
    ).toBe("can we setup telegram please");
  });

  it("removes an injected metadata block", () => {
    expect(cleanCandidateText('Conversation info (untrusted metadata):\n```json\n{"a":1}\n```\nhello')).toBe("hello");
  });

  it("dates from ISO text or an epoch in seconds or milliseconds", () => {
    expect(formatCandidateDate("2026-07-26T10:00:00.000Z")).toBe("26 Jul 2026");
    expect(formatCandidateDate(undefined, 1725000000)).toBe("30 Aug 2024");
    expect(formatCandidateDate(undefined, 1725000000000)).toBe("30 Aug 2024");
    expect(formatCandidateDate("not a date")).toBe("");
  });
});

describe("labels", () => {
  it("are one line cut at a word with a bare ellipsis, never a truncation sentence per row", () => {
    const sentence = `Connect ${"a Telegram bot ".repeat(30)}now.`;
    const c = one(hit({ provider: "skills", path: "long", rank: { name: "long", description: sentence } }));
    expect(c.label.length).toBeLessThanOrEqual(100);
    expect(c.label.endsWith("…")).toBe(true);
    expect(c.label).not.toContain("truncated");
    expect(c.label.slice(0, -1).endsWith(" ")).toBe(false);
    expect(sentence.startsWith(c.label.slice(0, -1))).toBe(true);
    expect(sentence.charAt(c.label.length - 1)).toBe(" ");
  });

  it("leaves a short one alone", () => {
    expect(candidateLabel("Send a message.")).toBe("Send a message.");
  });
});

describe("one builder per kind", () => {
  it("skill: name and full description, whitespace collapsed", () => {
    const c = one(
      hit({
        provider: "skills",
        path: "telegram-connect",
        snippet: "ignored",
        rank: { name: "telegram-connect", description: "Connect a Telegram bot.\n  Load when   the operator asks." },
      }),
    );
    expect(c).toMatchObject({
      kind: "skill",
      id: "telegram-connect",
      label: "Connect a Telegram bot.",
      text: "telegram-connect: Connect a Telegram bot. Load when the operator asks.",
      source: "skills",
      skillName: "telegram-connect",
    });
  });

  it("skill: dropped when it has no description", () => {
    expect(dropped(hit({ provider: "skills", path: "empty", rank: { name: "empty", description: "" } }))).toEqual({
      kind: "skill",
      id: "empty",
      source: "skills",
    });
  });

  it("tool: name and the first 400 characters of its description, said to be cut", () => {
    const description = `Send a message. ${"x".repeat(900)}`;
    const c = one(
      hit({ provider: "tools", type: "plugin", path: "telegram_send", rank: { name: "telegram_send", description } }),
    );
    expect(c.kind).toBe("tool");
    expect(c.id).toBe("telegram_send");
    expect(c.label).toBe("Send a message.");
    expect(
      c.text.startsWith(
        `telegram_send: ${description.slice(0, 400)}… This description is truncated at 400 characters.`,
      ),
    ).toBe(true);
  });

  it("tool: context_search is never offered as a result of itself", () => {
    const built = buildCandidates(
      [
        hit({
          provider: "tools",
          type: "plugin",
          path: "context_search",
          rank: { name: "context_search", description: "Default discovery search." },
        }),
        hit({
          provider: "tools",
          type: "plugin",
          path: "telegram_send",
          rank: { name: "telegram_send", description: "Send a message." },
        }),
      ],
      ROOTS,
    );
    expect(built.candidates.map((c) => c.id)).toEqual(["telegram_send"]);
    expect(built.unjudgeable).toEqual([]);
  });

  it("toolset: id, size and description, queued as its own source", () => {
    const c = one(
      hit({
        provider: "tools",
        type: "toolset",
        path: "channels",
        rank: { name: "channels", description: "Messaging channel tools.", toolCount: 3 },
      }),
    );
    expect(c).toMatchObject({
      kind: "toolset",
      id: "channels",
      text: "channels (3 tools): Messaging channel tools.",
      label: "3 tools: Messaging channel tools.",
      source: "tools",
      budgetSource: "toolsets",
    });
  });

  it("flow: name and description, with the workspace the next call needs", () => {
    const c = one(
      hit({
        provider: "flows",
        type: "flow",
        rank: {
          name: "voice-inbox",
          description: "Transcribe voice notes.",
          stepNames: ["a"],
          workspaceId: "ws-agent",
        },
      }),
    );
    expect(c).toMatchObject({
      kind: "flow",
      id: "voice-inbox ws:ws-agent",
      text: "voice-inbox: Transcribe voice notes.",
    });
  });

  it("flow: step names when there is no description; dropped with neither", () => {
    const c = one(
      hit({ provider: "flows", rank: { name: "digest", description: "", stepNames: ["collect", "summarise"] } }),
    );
    expect(c.text).toBe("digest: steps: collect, summarise");
    expect(c.label).toBe("flow with 2 steps: collect, summarise");
    expect(dropped(hit({ provider: "flows", rank: { name: "bare", description: "", stepNames: [] } })).kind).toBe(
      "flow",
    );
  });

  it("trigger: the event and the flow it starts", () => {
    const c = one(
      hit({
        provider: "triggers",
        type: "trigger",
        rank: { name: "voice-inbox", event: "event telegram.voice", workspaceId: "ws-agent" },
      }),
    );
    expect(c).toMatchObject({
      kind: "trigger",
      id: "trigger:voice-inbox ws:ws-agent",
      text: "trigger on event telegram.voice, starts flow voice-inbox",
    });
  });

  it("trigger: an event provider by name, kind and description", () => {
    const c = one(
      hit({
        provider: "triggers",
        type: "provider",
        rank: {
          name: "telegram-inbound",
          event: "channel-message",
          description: "Inbound Telegram messages.",
          workspaceId: "*",
        },
      }),
    );
    expect(c).toMatchObject({
      id: "provider:telegram-inbound ws:*",
      text: "telegram-inbound (channel-message event provider): Inbound Telegram messages.",
    });
  });

  it("existing agent: name, domain and strengths", () => {
    const c = one(
      hit({
        provider: "agents",
        type: "agent",
        rank: {
          name: "support-bot",
          displayName: "Telegram Support",
          domain: "support",
          description: "Answers customers. On Telegram.",
        },
      }),
    );
    expect(c).toMatchObject({
      kind: "agent",
      id: "support-bot",
      text: "Telegram Support (support): Answers customers. On Telegram.",
      label: "Telegram Support: Answers customers.",
      agentId: "support-bot",
    });
  });

  it("agent template: name, title, category and first sentence", () => {
    const c = one(
      hit({
        provider: "forge_templates",
        type: "template",
        rank: {
          name: "support-desk",
          displayName: "Sam",
          title: "Support Desk",
          category: "Support",
          description: "Answers customer messages. Escalates the rest.",
        },
      }),
    );
    expect(c).toMatchObject({
      kind: "template",
      id: "support-desk",
      text: "Sam, Support Desk (Support): Answers customer messages.",
    });
  });

  it("agent template: the verbose zero-hit catalogue listing is not a candidate", () => {
    const built = buildCandidates([hit({ provider: "forge_templates", type: "template", snippet: "listing" })], ROOTS);
    expect(built).toEqual({ candidates: [], unjudgeable: [] });
  });

  it("Fold hit: path:lines, chunk title, summary and section titles; the id is absolute when the root is known", () => {
    const c = one(
      hit({
        provider: "fold:player-one-docs",
        path: "runtime/extensions/telegram/src/channel.ts:292-677",
        filePath: "runtime/extensions/telegram/src/channel.ts",
        snippet: "raw snippet",
        rank: {
          title: "Telegram channel start-up",
          description: "Start-up and <mark>message</mark> handling.",
          sectionTitles: ["Voice note download", "Bot token check"],
        },
      }),
    );
    expect(c).toMatchObject({
      kind: "file",
      id: "/data/workspaces/docs/runtime/extensions/telegram/src/channel.ts:292-677",
      label: "Telegram channel start-up",
      text: "runtime/extensions/telegram/src/channel.ts:292-677 Telegram channel start-up: Start-up and message handling. Sections: Voice note download; Bot token check",
      fileKey: "/data/workspaces/docs/runtime/extensions/telegram/src/channel.ts",
      foldSlug: "player-one-docs",
    });
  });

  it("Fold hit: summary clipped at 400; a Fold-only id when the root has no copy here", () => {
    const c = one(
      hit({
        provider: "fold:unknown-root",
        path: "notes/a.md:1-9",
        filePath: "notes/a.md",
        rank: { title: "A", description: "y".repeat(1000) },
      }),
    );
    expect(c.id).toBe("fold:unknown-root notes/a.md:1-9");
    expect(c.fileKey).toBeUndefined();
    expect(c.text).toContain("… This summary is truncated at 400 characters. The original is 1000.");
  });

  it("Fold note whose title is its id carries no label, so the row does not say it twice", () => {
    const c = one(
      hit({
        provider: "fold:player-one-docs",
        path: "[98a44f0] runtime-v4: split the gateway",
        rank: { title: "[98a44f0] runtime-v4: split the gateway", description: "Commit splitting the gateway." },
      }),
    );
    expect(c.kind).toBe("note");
    expect(c.id).toBe("[98a44f0] runtime-v4: split the gateway");
    expect(c.label).toBe("");
  });

  it("Fold hit whose source has no copy on this host is named for the read action, with Fold's summary as its label", () => {
    const summary =
      "The operator decided to host the model catalogue remotely as signed JSON, refreshed every thirty minutes, with the gateway migration following.";
    const c = one(
      hit({
        provider: "fold:player-one",
        path: "planning/models/remote.md:1-112",
        filePath: "planning/models/remote.md",
        score: 0.8,
        rank: { title: "Remote catalogue", description: summary },
      }),
    );
    expect(c).toMatchObject({
      kind: "file",
      id: "fold:player-one planning/models/remote.md:1-112",
      foldOnly: true,
      retrievalScore: 0.8,
    });
    expect(c.fileKey).toBeUndefined();
    expect(c.label.startsWith("The operator decided to host the model catalogue remotely")).toBe(true);
    expect(c.label.length).toBeGreaterThan(100);
    expect(c.label.length).toBeLessThanOrEqual(160);
  });

  it("a repository source's Fold-only row names the repository, the path and then the summary", () => {
    const built = buildCandidates(
      [
        hit({
          provider: "fold:player-one",
          path: "planning/models/remote.md:1-112",
          filePath: "planning/models/remote.md",
          rank: { title: "Remote catalogue", description: "Host the catalogue remotely as signed JSON." },
        }),
      ],
      { ...ROOTS, foldRepos: new Map([["player-one", "player-one/player-one@main"]]) },
    );
    expect(built.candidates[0]).toMatchObject({
      id: "fold:player-one planning/models/remote.md:1-112",
      label:
        "player-one/player-one@main · planning/models/remote.md:1-112: Host the catalogue remotely as signed JSON.",
      foldOnly: true,
    });
    expect(built.candidates[0]?.text).toContain("[player-one/player-one@main] planning/models/remote.md:1-112");
  });

  it("includes foldSourceNames in judge text when a source has a display title without a repo", () => {
    const built = buildCandidates(
      [
        hit({
          provider: "fold:g1-orders-coop",
          path: "dev-skills/orders-coop-build-and-run/SKILL.md:1-40",
          filePath: "dev-skills/orders-coop-build-and-run/SKILL.md",
          rank: { title: "Build and run", description: "OrdersCoopApiFactory starts the service on Mongo." },
        }),
      ],
      {
        ...ROOTS,
        foldSourceNames: new Map([["g1-orders-coop", "Acme.Orders.Coop (Acme-Org/Acme.Orders.Coop)"]]),
      },
    );
    expect(built.candidates[0]?.text).toContain(
      "[Acme.Orders.Coop (Acme-Org/Acme.Orders.Coop)] dev-skills/orders-coop-build-and-run/SKILL.md:1-40",
    );
  });

  it("drops a Memory Space's scaffold files at the space root, and keeps a file of that name deeper down", () => {
    const fold = (filePath: string) =>
      hit({
        provider: "fold:player-one-docs",
        path: `${filePath}:1-5`,
        filePath,
        rank: { title: filePath, description: "Scaffold." },
      });
    const built = buildCandidates(
      ["SUMMARY.md", "READ.md", "WRITE.md", "NOTES.md", "RECALL.md", "notes/SUMMARY.md"].map(fold),
      ROOTS,
    );
    expect(built.candidates.map((c) => c.id)).toEqual(["/data/workspaces/docs/notes/SUMMARY.md:1-5"]);
    expect(built.unjudgeable.map((u) => u.id)).toHaveLength(5);
  });

  it("Fold hit from a Memory Space is a memory note", () => {
    const built = buildCandidates(
      [
        hit({
          provider: "fold:team-notes",
          path: "decisions/telegram.md:1-30",
          filePath: "decisions/telegram.md",
          rank: { title: "Telegram decision", description: "One bot per tenant." },
        }),
      ],
      { ...ROOTS, memorySpaceSlugs: new Set(["team-notes"]) },
    );
    expect(built.candidates[0]).toMatchObject({
      kind: "memory",
      id: "/data/memory/team-notes/decisions/telegram.md:1-30",
      fileKey: "/data/memory/team-notes/decisions/telegram.md",
    });
  });

  it("Fold hit from git history is a commit note", () => {
    const c = one(
      hit({
        provider: "fold:player-one-docs",
        path: "[98a44f0] runtime-v4: split the gateway",
        rank: { title: "[98a44f0] runtime-v4: split the gateway", description: "Split the gateway.", origin: "git" },
      }),
    );
    expect(c.kind).toBe("commit");
    expect(c.label).toBe("");
  });

  it("Fold hit without a file is a note; with neither title nor summary it is dropped", () => {
    expect(
      one(
        hit({
          provider: "fold:player-one-docs",
          path: "Voice memory",
          rank: { title: "Voice memory", description: "Voice notes are transcribed." },
        }),
      ).kind,
    ).toBe("note");
    expect(
      dropped(
        hit({
          provider: "fold:player-one-docs",
          path: "x.md",
          filePath: "x.md",
          snippet: "",
          rank: { description: "" },
        }),
      ).kind,
    ).toBe("file");
  });

  it("job: title, status and the matched text, not the title alone (#a)", () => {
    const raw = {
      source_id: "job-17",
      title: "Telegram onboarding",
      _formatted: { body: "Walk the operator through BotFather and test a <mark>voice</mark> note." },
      tags: ["job", "active"],
      updated_at: "2026-09-20T10:00:00.000Z",
    };
    const c = one(fts("job", raw, "job:job-17", "Telegram onboarding"));
    expect(c).toMatchObject({
      kind: "job",
      id: "job:job-17",
      label: "Telegram onboarding [active]",
      text: "Telegram onboarding [active]: Walk the operator through BotFather and test a voice note.",
    });
  });

  it("task: title, status and the matched text", () => {
    const raw = {
      source_id: "task-4",
      job_id: "job-17",
      title: "Transcribe the note",
      _formatted: { body: "Run the <mark>voice</mark> note through transcription." },
      tags: ["task", "claimed", "worker-1"],
    };
    expect(one(fts("task", raw, "task:task-4 (job:job-17)", "Transcribe the note (agent: worker-1)")).text).toBe(
      "Transcribe the note [claimed]: Run the voice note through transcription.",
    );
  });

  it("workspace file: path and the matched text the index returns, with the path echo removed (#a)", () => {
    const raw = {
      workspace_id: "ws-1",
      workspace_path: "notes/telegram.md",
      title: "telegram.md",
      _formatted: {
        body: "notes/<mark>telegram</mark>.md\nTeam space\nteam-space\n\nThe bot answers <mark>voice</mark> notes within a minute.",
      },
    };
    const c = one(fts("workspace_file", raw, "ws:ws-1 notes/telegram.md", "telegram.md"));
    expect(c).toMatchObject({
      kind: "file",
      // One read shape with Fold: the absolute path when the workspace root is known.
      id: "/data/workspaces/docs/notes/telegram.md",
      text: "notes/telegram.md: The bot answers voice notes within a minute.",
      fileKey: "/data/workspaces/docs/notes/telegram.md",
    });
    // The label is the matched text alone: no path, which the id already is.
    expect(c.label).toBe("The bot answers voice notes within a minute.");
  });

  it("workspace file: keeps the workspace-relative id when the workspace root is unknown", () => {
    const raw = {
      workspace_id: "ws-9",
      workspace_path: "a.md",
      _formatted: { body: "a.md\nDocs\n\nthe <mark>voice</mark> file" },
    };
    expect(one(fts("workspace_file", raw, "ws:ws-9 a.md", "a.md"))).toMatchObject({ id: "ws:ws-9 a.md" });
  });

  it("workspace file: the label starts shortly before the first match, not at the document's header", () => {
    const raw = {
      workspace_id: "ws-1",
      workspace_path: "notes/mai.md",
      _formatted: {
        body: "notes/mai.md\nMain\nmain\nMai's primary workspace\n\nNotes, drafts, receipts and everything else the operator keeps here for later reading. The bot answers <mark>voice</mark> notes within a minute.",
      },
    };
    const label = one(fts("workspace_file", raw, "ws:ws-1 notes/mai.md", "mai.md")).label;
    expect(label.startsWith("…")).toBe(true);
    expect(label).not.toContain("Mai's primary workspace");
    expect(label).not.toContain("Notes, drafts");
    expect(label).toContain("The bot answers voice notes");
  });

  it("workspace file: dropped when only its path matched, or nothing is highlighted", () => {
    const pathOnly = {
      workspace_id: "ws-1",
      workspace_path: "notes/telegram.md",
      _formatted: { body: "notes/<mark>telegram</mark>.md\nTeam space" },
    };
    expect(dropped(fts("workspace_file", pathOnly, "ws:ws-1 notes/telegram.md", "telegram.md"))).toEqual({
      kind: "file",
      id: "ws:ws-1 notes/telegram.md",
      source: "fts5",
    });
    const unhighlighted = { workspace_id: "ws-1", workspace_path: "b.md", _formatted: { body: "b.md\nsome text" } };
    expect(dropped(fts("workspace_file", unhighlighted, "ws:ws-1 b.md", "b.md")).kind).toBe("file");
    expect(
      dropped(fts("workspace_file", { workspace_id: "ws-1", workspace_path: "c.md" }, "ws:ws-1 c.md", "c.md")).kind,
    ).toBe("file");
  });

  describe("workspace file: the search indexer's header block is not the file's text (#841)", () => {
    // The indexer writes each workspace file as its path, the workspace's
    // name, slug and description, a blank line, then the file's text.
    const HEADERS: CandidateRoots = {
      ...ROOTS,
      workspaceHeaders: new Map([
        ["ws-1", ["Business Brain", "business-brain", "The operator's company brain.\nKept by Mai."]],
      ]),
    };
    const file = (workspacePath: string, body: string, roots: CandidateRoots = HEADERS) =>
      buildCandidates(
        [
          fts(
            "workspace_file",
            { workspace_id: "ws-1", workspace_path: workspacePath, _formatted: { body } },
            `ws:ws-1 ${workspacePath}`,
            workspacePath,
          ),
        ],
        roots,
      );

    it("strips it from the label and the ranker's text when the snippet opens inside it", () => {
      const { candidates } = file(
        "notes/pricing.md",
        "...Brain\nbusiness-brain\nThe operator's company <mark>brain</mark>.\nKept by Mai.\n\nPricing: the <mark>brain</mark> plan costs ten a month.",
      );
      expect(candidates[0]).toMatchObject({
        label: "Pricing: the brain plan costs ten a month.",
        text: "notes/pricing.md: Pricing: the brain plan costs ten a month.",
      });
    });

    it("strips it at the document's start, even when the workspace's own lines are not known", () => {
      const { candidates } = file(
        "a.md",
        "a.md\nDocs\ndocs\nShared <mark>voice</mark> docs\n\nThe <mark>voice</mark> bot.",
        { ...ROOTS, workspaceRoots: new Map() },
      );
      expect(candidates[0]).toMatchObject({ label: "The voice bot.", text: "a.md: The voice bot." });
    });

    it("drops the file when every match was in the header", () => {
      expect(
        file("notes/x.md", "notes/x.md\nBusiness <mark>Brain</mark>\nbusiness-brain\n\nNothing here.").candidates,
      ).toEqual([]);
      expect(file("notes/y.md", "...company <mark>brain</mark>.\nKept by Mai.\n\nNothing here.").unjudgeable).toEqual([
        { kind: "file", id: "ws:ws-1 notes/y.md", source: "fts5" },
      ]);
    });

    it("leaves a snippet that opens inside the file's own text alone", () => {
      const { candidates } = file("notes/z.md", "...kept by the team.\n\nThe <mark>brain</mark> plan.");
      expect(candidates[0]?.text).toContain("kept by the team. The brain plan.");
    });
  });

  it("drops a Memory Space's scaffold files at its root from full-text rows too (#841)", () => {
    const row = (workspacePath: string) =>
      fts(
        "workspace_file",
        {
          workspace_id: "ws-1",
          workspace_path: workspacePath,
          _formatted: { body: `${workspacePath}\nDocs\n\nThe <mark>brain</mark> summary.` },
        },
        `ws:ws-1 ${workspacePath}`,
        workspacePath,
      );
    const built = buildCandidates(
      ["business-brain/SUMMARY.md", "business-brain/RECALL.md", "business-brain/notes/SUMMARY.md", "SUMMARY.md"].map(
        row,
      ),
      { ...ROOTS, memorySpaceRoots: ["/data/workspaces/docs/business-brain/"] },
    );
    expect(built.candidates.map((c) => c.id)).toEqual([
      "/data/workspaces/docs/business-brain/notes/SUMMARY.md",
      "/data/workspaces/docs/SUMMARY.md",
    ]);
    expect(built.unjudgeable.map((u) => u.id)).toEqual([
      "/data/workspaces/docs/business-brain/SUMMARY.md",
      "/data/workspaces/docs/business-brain/RECALL.md",
    ]);
  });

  it("full-text skill row: key and matched text", () => {
    const raw = { skill_key: "telegram-connect", _formatted: { body: "Connect a <mark>Telegram</mark> bot." } };
    expect(one(fts("skill", raw, "skill:telegram-connect", "Connect a Telegram bot."))).toMatchObject({
      kind: "skill",
      id: "telegram-connect",
      text: "telegram-connect: Connect a Telegram bot.",
      skillName: "telegram-connect",
    });
  });

  it("full-text agent row: title, id and matched text", () => {
    const raw = {
      source_id: "support-bot",
      title: "Telegram Support",
      _formatted: { body: "Answers on <mark>Telegram</mark>." },
    };
    expect(one(fts("agent", raw, "agent:support-bot", "Answers on Telegram."))).toMatchObject({
      kind: "agent",
      id: "support-bot",
      text: "Telegram Support (support-bot): Answers on Telegram.",
    });
  });
});

describe("the judge reads a skill's description and a tool's summary, and sees what a thing costs", () => {
  const skill = (rank: NonNullable<UnifiedResult["rank"]>) => hit({ provider: "skills", path: rank.name ?? "x", rank });
  const tool = (rank: NonNullable<UnifiedResult["rank"]>) =>
    hit({ provider: "tools", type: "plugin", path: rank.name ?? "x", rank });

  it("skill: the description is the text, whole, and its first sentence the label", () => {
    const c = one(
      skill({
        name: "telegram-connect",
        description: "Wiring a Telegram bot to this instance.\n  For a brief about Telegram setup.",
      }),
    );
    expect(c.text).toBe("telegram-connect: Wiring a Telegram bot to this instance. For a brief about Telegram setup.");
    expect(c.label).toBe("Wiring a Telegram bot to this instance.");
  });

  it("skill: a summary on the row is not read, the description is a skill's one text", () => {
    const c = one(skill({ name: "one-text", description: "Does the thing.", summary: "A retired second text." }));
    expect(c.text).toBe("one-text: Does the thing.");
    expect(dropped(skill({ name: "none", description: "", summary: "A retired second text." }))).toMatchObject({
      kind: "skill",
      id: "none",
    });
  });

  it("skill: a description up to the judge's limit is read whole, and only a longer one is clipped", () => {
    const whole = one(skill({ name: "full", description: "y".repeat(SKILL_DESCRIPTION_MAX_CHARS) }));
    expect(whole.text).toBe(`full: ${"y".repeat(SKILL_DESCRIPTION_MAX_CHARS)}`);
    const long = one(skill({ name: "long", description: "y".repeat(2000) }));
    expect(long.text.startsWith(`long: ${"y".repeat(SKILL_DESCRIPTION_MAX_CHARS)}`)).toBe(true);
    expect(long.text.length).toBeLessThan(1500);
  });

  it("tool: the summary is the text, the description's first sentence the label", () => {
    const description = `Send a message to a chat. ${"x".repeat(900)}`;
    const c = one(tool({ name: "telegram_send", description, summary: "Telling someone on Telegram." }));
    expect(c.text).toBe("telegram_send: Telling someone on Telegram.");
    expect(c.label).toBe("Send a message to a chat.");
  });

  it("full-text skill row: the description of the body the caller would load replaces the matched text", () => {
    const rank = {
      ...buildFts5RankFacts(
        { skill_key: "telegram-connect", _formatted: { body: "a <mark>Telegram</mark> bot." } },
        "skill",
      ),
      description: "Wiring a Telegram bot.",
      sizeBytes: 2048,
    };
    const c = one(
      hit({ provider: "fts5", type: "skill", path: "skill:telegram-connect", snippet: "a Telegram bot.", rank }),
    );
    expect(c).toMatchObject({ text: "telegram-connect: Wiring a Telegram bot.", sizeBytes: 2048 });
  });

  it("carries the size the source knew, on a skill, a tool and a toolset", () => {
    expect(one(skill({ name: "a-skill", description: "Does it.", sizeBytes: 5120 })).sizeBytes).toBe(5120);
    expect(one(tool({ name: "a_tool", description: "Does it.", sizeBytes: 812 })).sizeBytes).toBe(812);
    const set = one(
      hit({
        provider: "tools",
        type: "toolset",
        path: "channels",
        rank: { name: "channels", description: "Messaging channel tools.", toolCount: 3, sizeBytes: 4400 },
      }),
    );
    expect(set.sizeBytes).toBe(4400);
  });

  it("leaves the size out when the source did not know it, rather than saying zero", () => {
    expect(one(skill({ name: "unsized", description: "Does it." }))).not.toHaveProperty("sizeBytes");
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(one(skill({ name: "odd", description: "Does it.", sizeBytes: bad }))).not.toHaveProperty("sizeBytes");
    }
    expect(one(skill({ name: "empty", description: "Does it.", sizeBytes: 0 })).sizeBytes).toBe(0);
  });

  it("a skill found two ways keeps the catalogue row's description and size", () => {
    const catalogue = skill({
      name: "telegram-connect",
      description: "Wiring Telegram.",
      sizeBytes: 900,
    });
    const full = hit({
      provider: "fts5",
      type: "skill",
      path: "skill:telegram-connect",
      snippet: "Connect.",
      rank: buildFts5RankFacts(
        { skill_key: "telegram-connect", _formatted: { body: "Connect a <mark>bot</mark>." } },
        "skill",
      ),
    });
    const merged = mergeDuplicateCandidates(buildCandidates([full, catalogue], ROOTS).candidates);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ text: "telegram-connect: Wiring Telegram.", sizeBytes: 900 });
  });
});

describe("chats", () => {
  const sessionRow = fts(
    "session",
    {
      session_key: CHAT,
      session_title: "Telegram setup",
      _formatted: { session_title: "<mark>Telegram</mark> setup" },
    },
    'chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10 (main, "Telegram setup")',
    "Telegram setup",
    { sessionKey: CHAT, sessionTitle: "Telegram setup" },
  );
  const message = (entryId: string, role: string, body: string, messageCreatedAt?: string) =>
    fts(
      "session_message",
      {
        session_key: CHAT,
        entry_id: entryId,
        message_role: role,
        _formatted: { body },
        message_created_at: messageCreatedAt,
      },
      `chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10@${entryId}`,
      body.replace(/<\/?mark>/g, ""),
      { sessionKey: CHAT, sessionTitle: "Telegram setup", role, entryId, entryTs: 1725000000 },
    );

  it("title, date and up to two matched messages as role: text, as one candidate", () => {
    const { candidates, unjudgeable } = buildCandidates(
      [
        sessionRow,
        message("a-3", "user", "can we setup <mark>telegram</mark>", "2026-07-26T10:00:00.000Z"),
        message("a-5", "assistant", "Paste the bot token <!-- clientId:x --> for <mark>telegram</mark>."),
        message("a-7", "user", "and <mark>telegram</mark> voice?"),
      ],
      ROOTS,
    );
    expect(unjudgeable).toEqual([]);
    expect(candidates).toEqual([
      {
        kind: "chat",
        id: "chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10@a-3",
        label: '[agent main · operator] "Telegram setup" (26 Jul 2026): "can we setup telegram"',
        text: '[agent main] "Telegram setup" (26 Jul 2026): operator: can we setup telegram / agent main: Paste the bot token for telegram.',
        source: "fts5",
        sources: ["fts5"],
        budgetSource: "fts5",
        names: ["Telegram setup"],
        contentKey: "can we setup telegram\npaste the bot token for telegram.",
      },
    ]);
  });

  it("is dropped when it matched only on its title", () => {
    const { candidates, unjudgeable } = buildCandidates(
      [sessionRow, message("a-9", "user", "an unrelated message with no highlight")],
      ROOTS,
    );
    expect(candidates).toEqual([]);
    expect(unjudgeable).toEqual([
      { kind: "chat", id: "chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10", source: "fts5" },
    ]);
  });

  it("strips an attachment manifest the index snippet cut open or cut short", () => {
    const { candidates } = buildCandidates(
      [
        message(
          "m-1",
          "user",
          'here is the <mark>image</mark> <chat-attachments>[{"path":"inbox/a.png","mimeType":"<mark>image</mark>/png"',
        ),
        message(
          "m-2",
          "assistant",
          'png","size":2048}]</chat-attachments> I saved the <mark>image</mark> to your inbox',
        ),
      ],
      ROOTS,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].label).not.toContain("chat-attachments");
    expect(candidates[0].label).not.toContain("{");
    expect(candidates[0].text).toBe(
      '[agent main] "Telegram setup" (30 Aug 2024): operator: here is the image / agent main: I saved the image to your inbox',
    );
  });

  it("leaves a raw session key out of the label: the date and the matched text say more", () => {
    const key = "agent:eira:subagent:a2a-7f3c2b10";
    const row = fts(
      "session_message",
      {
        session_key: key,
        entry_id: "e-1",
        message_role: "assistant",
        _formatted: { body: "the <mark>Local</mark> pilot starts in Malta" },
      },
      "chat:eira/subagent/a2a-7f3c2b10@e-1",
      "the Local pilot starts in Malta",
      { sessionKey: key, sessionTitle: key, role: "assistant", entryId: "e-1", entryTs: 1725000000 },
    );
    expect(one(row).label).toBe('[agent eira · the agent] 30 Aug 2024: "the Local pilot starts in Malta"');
    // A real title stays.
    expect(one(message("a-3", "user", "can we setup <mark>telegram</mark>", "2026-07-26T10:00:00.000Z")).label).toBe(
      '[agent main · operator] "Telegram setup" (26 Jul 2026): "can we setup telegram"',
    );
  });

  it("drops a chat whose only matches are the platform's own system entries", () => {
    const system = (entryId: string, role: string, body: string) =>
      fts(
        "session_message",
        { session_key: CHAT, entry_id: entryId, message_role: role, _formatted: { body } },
        `chat:x@${entryId}`,
        body,
        { sessionKey: CHAT, sessionTitle: "Shakedown", role, entryId },
      );
    const built = buildCandidates(
      [
        system("s-1", "system", "Work stopped: <mark>disk</mark> space critically low"),
        system("s-2", "user", "[system] Work stopped: <mark>disk</mark> space critically low"),
      ],
      ROOTS,
    );
    expect(built.candidates).toEqual([]);
    expect(built.unjudgeable).toEqual([
      { kind: "chat", id: "chat:main/aa/6f1c2b9e-1d2a-4c55-9a51-0c6b8f0e7a10", source: "fts5" },
    ]);
  });

  it("merges chats whose matched text is the same, keeping the first the index returned", () => {
    const briefing = "<mark>Local</mark> One is a cooperative food delivery network.";
    const rows = ["agent:eira:subagent:a2a-1", "agent:yuna:subagent:a2a-2", "agent:suki:subagent:a2a-3"].map(
      (key, index) =>
        fts(
          "session_message",
          { session_key: key, entry_id: `b-${index}`, message_role: "user", _formatted: { body: briefing } },
          `chat:${index}`,
          "Example Org is a cooperative food delivery network.",
          { sessionKey: key, sessionTitle: key, role: "user", entryId: `b-${index}` },
        ),
    );
    const merged = mergeDuplicateCandidates(buildCandidates(rows, ROOTS).candidates);
    expect(merged.map((c) => c.id)).toEqual(["chat:eira/subagent/a2a-1@b-0"]);
  });

  it("leaves the title out of a subagent, cron or a2a chat's label, whatever the title says", () => {
    const labelFor = (key: string, title: string) =>
      one(
        fts(
          "session_message",
          {
            session_key: key,
            entry_id: "e-1",
            message_role: "user",
            _formatted: { body: "the <mark>Local</mark> pilot" },
          },
          "chat:x@e-1",
          "the Local pilot",
          { sessionKey: key, sessionTitle: title, role: "user", entryId: "e-1", entryTs: 1725000000 },
        ),
      ).label;
    expect(labelFor("agent:suki:subagent:9f2", "You are running as a subagent (depth 1/3)")).toBe(
      '[agent suki · another agent] 30 Aug 2024: "the Local pilot"',
    );
    expect(labelFor("agent:main:cron:daily-digest:run:7", "Reply with exactly this")).toBe(
      '[agent main · scheduled job] 30 Aug 2024: "the Local pilot"',
    );
    // Another instance's words are an external sender's: fenced, title left out all the same.
    const a2a = labelFor("agent:main:a2a:4c1d", "Hello from the other instance");
    expect(a2a).toMatch(/^\[agent main · external sender via a2a\] <<<EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]+">>>/);
    expect(a2a).toContain('--- 30 Aug 2024: "the Local pilot" <<<END_EXTERNAL_UNTRUSTED_CONTENT');
    expect(a2a).not.toContain("Hello from the other instance");
    expect(labelFor("agent:main:aa:6f1c2b9e", "Example Org pilot")).toBe(
      '[agent main · operator] "Example Org pilot" (30 Aug 2024): "the Local pilot"',
    );
  });

  it("counts a matched compaction report as a summary line", () => {
    const report = fts(
      "compaction_report",
      { session_key: CHAT, entry_id: "cmp-1", _formatted: { body: "The operator connected <mark>Telegram</mark>." } },
      "chat:x (compaction_report)",
      "The operator connected Telegram.",
      { sessionKey: CHAT, entryId: "cmp-1" },
    );
    expect(one(report).text).toBe('[agent main] "Untitled chat": compaction summary: The operator connected Telegram.');
  });
});

describe("chats only meaning found", () => {
  const LISBON = "agent:main:aa:0d6f2a11-3b4c-4d5e-8f90-112233445566";

  it("a summary is judged, says it matched by meaning, and waits in the full-text bucket", () => {
    const summary = {
      ...fts(
        "compaction_report",
        { session_key: CHAT, entry_id: "cmp-2", _formatted: { body: "We booked flights to Lisbon." } },
        "chat:x (compaction_report)",
        "We booked flights to Lisbon.",
        { sessionKey: CHAT, entryId: "cmp-2" },
      ),
      matchedBy: "meaning" as const,
      bucket: "full text" as const,
    };
    const built = one(summary);
    expect(built.text).toContain("(summary, matched by meaning)");
    expect(built.bucket).toBe("full text");
  });

  it("a chat only its title tied to the question is judged on its title, in the full-text bucket", () => {
    const titleRow = (matchedBy?: "meaning") => ({
      ...fts("session", { session_key: LISBON, title: "Lisbon" }, "chat:y", "Lisbon", {
        sessionKey: LISBON,
        sessionTitle: "Lisbon",
      }),
      ...(matchedBy ? { matchedBy } : {}),
      bucket: "full text" as const,
    });
    const built = one(titleRow("meaning"));
    expect(built.text).toContain("the chat's title, matched by meaning");
    // Without its bucket the row waits for whatever places the other buckets leave.
    expect(built.bucket).toBe("full text");
    // A title row the words found, with no message, stays unjudgeable as before.
    expect(dropped(titleRow()).kind).toBe("chat");
  });
});

/** The bucket each source declares (`sources/kinds/`). */
function bucketOf(source: string): SourceBucket | undefined {
  if (source.startsWith("fold:")) {
    return "memory";
  }
  const buckets: Record<string, SourceBucket> = {
    fts5: "full text",
    tools: "tools",
    skills: "skills",
    flows: "flows",
    triggers: "flows",
    agents: "agents",
    forge_templates: "agents",
  };
  return buckets[source];
}

function candidate(overrides: Partial<Candidate> & Pick<Candidate, "kind" | "id" | "source">): Candidate {
  return {
    label: overrides.id,
    text: overrides.id,
    sources: [overrides.source],
    budgetSource: overrides.source,
    bucket: bucketOf(overrides.source),
    ...overrides,
  };
}

describe("duplicate merging", () => {
  it("one skill found three ways is one candidate, and the skills catalogue's row wins", () => {
    const fts5Skill = candidate({
      kind: "skill",
      id: "telegram-connect",
      source: "fts5",
      skillName: "telegram-connect",
    });
    const foldFile = candidate({
      kind: "file",
      id: "/data/skills/telegram-connect/SKILL.md:1-40",
      source: "fold:player-one-docs",
      skillName: "telegram-connect",
      fileKey: "/data/skills/telegram-connect/SKILL.md",
    });
    const catalogue = candidate({
      kind: "skill",
      id: "telegram-connect",
      source: "skills",
      skillName: "telegram-connect",
      text: "full",
    });
    const other = candidate({ kind: "tool", id: "telegram_send", source: "tools" });
    const merged = mergeDuplicateCandidates([fts5Skill, other, foldFile, catalogue]);
    expect(merged.map((c) => [c.kind, c.id, c.source])).toEqual([
      ["tool", "telegram_send", "tools"],
      ["skill", "telegram-connect", "skills"],
    ]);
    expect(merged[1].text).toBe("full");
    expect(merged[1].sources).toEqual(["fts5", "fold:player-one-docs", "skills"]);
  });

  it("two SKILL.md files with the same folder name stay two files when no skill was found", () => {
    const a = candidate({
      kind: "file",
      id: "/a/x/SKILL.md",
      source: "fold:a",
      skillName: "x",
      fileKey: "/a/x/SKILL.md",
    });
    const b = candidate({
      kind: "file",
      id: "/b/x/SKILL.md",
      source: "fold:b",
      skillName: "x",
      fileKey: "/b/x/SKILL.md",
    });
    expect(mergeDuplicateCandidates([a, b])).toHaveLength(2);
  });

  it("a file Fold and full-text search both index is one candidate, and Fold's row wins (#b)", () => {
    const fromFts = candidate({
      kind: "file",
      id: "ws:ws-1 notes/telegram.md",
      source: "fts5",
      fileKey: "/data/workspaces/docs/notes/telegram.md",
    });
    const fromFold = candidate({
      kind: "file",
      id: "/data/workspaces/docs/notes/telegram.md:1-40",
      source: "fold:player-one-docs",
      fileKey: "/data/workspaces/docs/notes/telegram.md",
    });
    const elsewhere = candidate({
      kind: "file",
      id: "ws:ws-1 other.md",
      source: "fts5",
      fileKey: "/data/workspaces/docs/other.md",
    });
    const merged = mergeDuplicateCandidates([fromFts, elsewhere, fromFold]);
    expect(merged.map((c) => c.id)).toEqual(["ws:ws-1 other.md", "/data/workspaces/docs/notes/telegram.md:1-40"]);
    expect(merged[1].sources).toEqual(["fts5", "fold:player-one-docs"]);
  });

  it("files without a resolved path are never merged", () => {
    const a = candidate({ kind: "file", id: "ws:ws-9 a.md", source: "fts5" });
    const b = candidate({ kind: "file", id: "a.md:1-3", source: "fold:x" });
    expect(mergeDuplicateCandidates([a, b])).toHaveLength(2);
  });

  it("an agent found by the registry and the full-text index is one candidate, the registry's", () => {
    const fromFts = candidate({ kind: "agent", id: "support-bot", source: "fts5", agentId: "support-bot" });
    const fromRegistry = candidate({
      kind: "agent",
      id: "support-bot",
      source: "agents",
      agentId: "support-bot",
      text: "registry",
    });
    expect(mergeDuplicateCandidates([fromFts, fromRegistry])).toEqual([
      { ...fromRegistry, sources: ["fts5", "agents"] },
    ]);
  });
});

describe("query angles", () => {
  it("interleave by rank, keep the first sighting, and keep two distinct jobs with one title", () => {
    const job = (id: string) =>
      hit({ provider: "fts5", type: "job", path: `job:${id}`, snippet: "Send the daily summary email of new tasks" });
    const fold = (lines: string) =>
      hit({ provider: "fold:player-one-docs", path: `a.md:${lines}`, filePath: "a.md", snippet: lines });
    const merged = mergeQueryAngles([
      [job("1"), fold("1-9")],
      [job("2"), job("1"), fold("20-30")],
    ]);
    expect(merged.map((r) => r.path)).toEqual(["job:1", "job:2", "a.md:1-9"]);
  });
});

describe("the bucket budget", () => {
  const PLAN = { buckets: RANKED_BUCKETS, total: RANKED_TOTAL_BUDGET, capOf: rankedSourceCap };
  const rows = (
    source: string,
    n: number,
    options: { score?: (index: number) => number; budgetSource?: string } = {},
  ) =>
    Array.from({ length: n }, (_, index) =>
      candidate({
        kind: source.startsWith("fold:") ? "file" : "tool",
        id: `${source}-${index + 1}`,
        source: options.budgetSource === "toolsets" ? "tools" : source,
        budgetSource: options.budgetSource ?? source,
        ...(options.score ? { retrievalScore: options.score(index) } : {}),
      }),
    );
  const count = (sent: Candidate[], test: (c: Candidate) => boolean) => sent.filter(test).length;
  const isFold = (c: Candidate) => c.budgetSource.startsWith("fold:");
  const fiveFoldSources = () =>
    ["a", "b", "c", "d", "e"].flatMap((name) => rows(`fold:${name}`, 15, { score: (i) => 0.9 - i / 100 }));

  it("adds the shares and the spare up to the total", () => {
    expect(RANKED_BUCKETS.reduce((sum, bucket) => sum + bucket.share, 0) + RANKED_SPARE_SHARE).toBe(
      RANKED_TOTAL_BUDGET,
    );
  });

  it("lets five Fold sources take no more than the memory share while other buckets have candidates", () => {
    const all = [
      ...fiveFoldSources(),
      ...rows("fts5", 20),
      ...rows("tools", 12),
      ...rows("toolsets", 4, { budgetSource: "toolsets" }),
      ...rows("skills", 12),
      ...rows("flows", 6),
      ...rows("triggers", 6),
      ...rows("agents", 6),
      ...rows("forge_templates", 6),
    ];
    const { sent } = fillBucketBudget(all, PLAN);
    expect(sent).toHaveLength(80);
    // Its 24, then the spare handed round the buckets that still have
    // candidates, memory first in each round: one place in each of two rounds.
    expect(count(sent, isFold)).toBe(26);
    expect(count(sent, (c) => c.budgetSource === "tools" || c.budgetSource === "toolsets")).toBe(13);
  });

  it("gives a small Fold source its top two, however low it scores against the others", () => {
    const small = rows("fold:small", 3, { score: (i) => 0.2 - i / 100 });
    const { sent } = fillBucketBudget(
      [...fiveFoldSources(), ...small, ...rows("fts5", 15), ...rows("tools", 10)],
      PLAN,
    );
    expect(sent.map((c) => c.id)).toEqual(expect.arrayContaining(["fold:small-1", "fold:small-2"]));
    expect(sent.map((c) => c.id)).not.toContain("fold:small-3");
  });

  it("fills the memory share after the top twos by best Fold score across sources", () => {
    const high = rows("fold:high", 15, { score: (i) => 0.95 - i / 1000 });
    const higher = rows("fold:higher", 15, { score: (i) => 0.96 - i / 1000 });
    const low = rows("fold:low", 15, { score: (i) => 0.3 - i / 1000 });
    const { sent } = fillBucketBudget([...low, ...high, ...higher, ...rows("fts5", 15), ...rows("skills", 10)], {
      ...PLAN,
      total: 49,
    });
    // 24 memory: two from each source, then eighteen more by best score.
    expect(count(sent, (c) => c.budgetSource === "fold:low")).toBe(2);
    expect(count(sent, (c) => c.budgetSource === "fold:high" || c.budgetSource === "fold:higher")).toBe(22);
  });

  it("spills unused shares over to the buckets that still have candidates", () => {
    const { sent } = fillBucketBudget(
      [
        ...fiveFoldSources(),
        ...rows("fts5", 30),
        ...rows("tools", 10),
        ...rows("toolsets", 3, { budgetSource: "toolsets" }),
      ],
      PLAN,
    );
    expect(sent).toHaveLength(80);
    expect(count(sent, (c) => c.budgetSource === "fts5")).toBe(15);
    expect(count(sent, (c) => c.budgetSource === "tools" || c.budgetSource === "toolsets")).toBe(13);
    expect(count(sent, isFold)).toBe(52);
  });

  it("keeps task_add in on a search shaped like lane C's daily-email probe", () => {
    const tools = [
      "flow_describe",
      "flow_runs_start",
      "cron_create",
      "cron_list",
      "email_send",
      "gmail_search",
      "resend_send",
      "channel_send",
      "task_add",
      "task_list",
    ].map((id) => candidate({ kind: "tool", id, source: "tools" }));
    const all = [
      ...fiveFoldSources(),
      ...rows("fts5", 15),
      ...rows("skills", 10),
      ...tools,
      ...rows("toolsets", 3, { budgetSource: "toolsets" }),
      ...rows("flows", 5),
      ...rows("triggers", 5),
      ...rows("agents", 5),
      ...rows("forge_templates", 5),
    ];
    expect(fillBucketBudget(all, PLAN).sent.map((c) => c.id)).toContain("task_add");
  });

  it("puts a source it has never heard of in the bucket the source declares", () => {
    const newcomer = Array.from({ length: 3 }, (_, index) => ({
      ...candidate({ kind: "chat", id: `chat-meaning-${index + 1}`, source: "chat-meaning", bucket: "memory" }),
      retrievalScore: 0.5,
    }));
    const { sent } = fillBucketBudget([...fiveFoldSources(), ...newcomer], { ...PLAN, total: 24 });
    // It waits in memory beside the Fold sources, so its top two are in, as
    // any memory source's are, and its third loses to better Fold rows.
    expect(sent.map((c) => c.id)).toEqual(expect.arrayContaining(["chat-meaning-1", "chat-meaning-2"]));
    expect(sent.map((c) => c.id)).not.toContain("chat-meaning-3");
  });

  it("lets a source that declares no bucket compete for spare places only", () => {
    const all = [...rows("fts5", 15), ...rows("stray", 5)];
    // No share: with nothing spare it gets nothing...
    expect(count(fillBucketBudget(all, { ...PLAN, total: 15 }).sent, (c) => c.budgetSource === "stray")).toBe(0);
    // ...and it takes the places the others leave.
    const { sent } = fillBucketBudget(all, { ...PLAN, total: 17 });
    expect(count(sent, (c) => c.budgetSource === "fts5")).toBe(15);
    expect(count(sent, (c) => c.budgetSource === "stray")).toBe(2);
  });

  it("sends every candidate of a source the call named first, out of its own bucket's share", () => {
    // Roll 60 on mai: the named fold space scored below the caller's own Spaces.
    const named = rows("fold:named", 15, { score: (i) => 0.2 - i / 100 }).map((c) => ({ ...c, named: true as const }));
    const { sent, overBudget } = fillBucketBudget(
      [...fiveFoldSources(), ...named, ...rows("fts5", 15), ...rows("tools", 10)],
      PLAN,
    );
    expect(sent).toHaveLength(80);
    expect(sent.slice(0, 15).map((c) => c.budgetSource)).toEqual(Array(15).fill("fold:named"));
    expect(overBudget.some((c) => c.named)).toBe(false);
    // The other buckets keep their shares: the named source took memory's.
    expect(count(sent, (c) => c.budgetSource === "fts5")).toBe(15);
    expect(count(sent, (c) => c.budgetSource === "tools")).toBe(10);
  });

  it("still holds a named source to its own cap, and a total smaller than what it found", () => {
    const named = rows("fold:named", 20).map((c) => ({ ...c, named: true as const }));
    expect(count(fillBucketBudget(named, PLAN).sent, (c) => c.named === true)).toBe(15);
    const { sent, overBudget } = fillBucketBudget([...named, ...rows("fts5", 5)], { ...PLAN, total: 10 });
    expect(sent.map((c) => c.budgetSource)).toEqual(Array(10).fill("fold:named"));
    expect(count(overBudget, (c) => c.budgetSource === "fts5")).toBe(5);
  });

  it("alternates the two sources of a shared bucket and still applies each source's own cap", () => {
    const { sent, overBudget } = fillBucketBudget([...rows("flows", 9), ...rows("triggers", 2)], { ...PLAN, total: 5 });
    expect(sent.map((c) => c.id)).toEqual(["flows-1", "triggers-1", "flows-2", "triggers-2", "flows-3"]);
    expect(overBudget.map((c) => c.id)).toEqual(expect.arrayContaining(["flows-6", "flows-9"]));
  });
});

describe("raw mode's relevance gates in ranked mode", () => {
  it("keeps no Forge template under raw mode's score floor", () => {
    const template = (id: string, score?: number) =>
      hit({
        provider: "forge_templates",
        type: "template",
        path: id,
        ...(score === undefined ? {} : { score }),
        rank: { name: id },
      });
    const kept = applyCatalogueGates([
      template("support-desk", 1.8),
      template("china-marketing-specialist", 0.31),
      template("translator-localizer", 0.59),
      template("unscored"),
      hit({ provider: "skills", path: "low", score: 0.01 }),
    ]);
    expect(kept.map((r) => r.path)).toEqual(["support-desk", "unscored", "low"]);
  });
});

describe("name matches go first in their own source", () => {
  const fold = (source: string, file: string, title = "") =>
    candidate({ kind: "file", id: `/data/${file}`, source, label: title, names: [title, file] });

  it("Local: the project's own concept note survives the budget however deep Fold returned it", () => {
    const foldRows = Array.from({ length: 11 }, (_, index) => ({
      ...fold("fold:mai", `engram/events/2026/09/${index + 1}.md`, `Event ${index + 1}`),
      retrievalScore: 0.5 - index / 100,
    }));
    const localOne = {
      ...fold("fold:mai", "engram/concepts/projects/local-one.md", "Example Org project"),
      retrievalScore: 0.2,
    };
    const scoredFold = (source: string) =>
      Array.from({ length: 15 }, (_, index) => ({
        ...candidate({ kind: "file", id: `${source}-${index + 1}`, source, names: [`${source}-${index + 1}`] }),
        retrievalScore: 0.9 - index / 100,
      }));
    const filler = (source: string, n: number) =>
      Array.from({ length: n }, (_, index) =>
        candidate({ kind: "tool", id: `${source}-${index + 1}`, source, names: [`${source}-${index + 1}`] }),
      );
    const templates = [
      "translator-localizer",
      "china-marketing-specialist",
      "localisation-lead",
      "local-seo",
      "a",
      "b",
    ].map((id) => candidate({ kind: "template", id, source: "forge_templates", names: [id] }));
    const candidates = [
      ...filler("fts5", 15),
      ...filler("skills", 10),
      ...filler("tools", 10),
      ...Array.from({ length: 3 }, (_, index) =>
        candidate({
          kind: "toolset",
          id: `set-${index}`,
          source: "tools",
          budgetSource: "toolsets",
          names: [`set-${index}`],
        }),
      ),
      ...templates,
      ...filler("agents", 5),
      ...filler("flows", 5),
      ...filler("triggers", 5),
      ...foldRows,
      localOne,
      ...scoredFold("fold:x"),
      ...scoredFold("fold:y"),
      ...scoredFold("fold:z"),
      ...scoredFold("fold:w"),
    ];

    const plan = { buckets: RANKED_BUCKETS, total: RANKED_TOTAL_BUDGET, capOf: rankedSourceCap };
    // Without the name rule the memory share goes to the higher-scoring sources.
    expect(fillBucketBudget(candidates, plan).sent.map((c) => c.id)).not.toContain(localOne.id);

    const ordered = prioritiseNameMatches(candidates, "Local");
    const { sent } = fillBucketBudget(ordered, plan);
    expect(sent.map((c) => c.id)).toContain(localOne.id);
    // It moved to the front of its own source, and nothing moved between sources.
    expect(ordered.filter((c) => c.source === "fold:mai")[0]).toMatchObject({ id: localOne.id, nameMatch: true });
    expect(ordered.map((c) => c.budgetSource)).toEqual(candidates.map((c) => c.budgetSource));
    // "localizer" and "localisation" are other words: those templates keep their places.
    expect(ordered.filter((c) => c.source === "forge_templates").map((c) => c.id)).toEqual([
      "local-seo",
      "translator-localizer",
      "china-marketing-specialist",
      "localisation-lead",
      "a",
      "b",
    ]);
  });

  it("Generation One: a row whose title carries every search word goes first", () => {
    const rows = [
      fold("fold:mai", "infra/servers.md", "Server inventory"),
      fold("fold:mai", "infra/github.md", "Expo GitHub App — Acme-Org org"),
      fold("fold:mai", "notes/one-generation.md", "One more generation of notes"),
    ];
    expect(prioritiseNameMatches(rows, "Generation One").map((c) => c.id)).toEqual([
      "/data/infra/github.md",
      "/data/notes/one-generation.md",
      "/data/infra/servers.md",
    ]);
  });

  it("needs every search word, ignores one-character words, and reads any script", () => {
    const rows = [
      candidate({ kind: "skill", id: "telegram-connect", source: "skills", names: ["telegram-connect"] }),
      candidate({ kind: "skill", id: "telegram-voice", source: "skills", names: ["telegram-voice"] }),
      candidate({ kind: "skill", id: "café-notizen", source: "skills", names: ["Café-Notizen"] }),
    ];
    expect(prioritiseNameMatches(rows, "telegram voice").map((c) => c.id)).toEqual([
      "telegram-voice",
      "telegram-connect",
      "café-notizen",
    ]);
    expect(prioritiseNameMatches(rows, "a café").map((c) => c.id)).toEqual([
      "café-notizen",
      "telegram-connect",
      "telegram-voice",
    ]);
    expect(prioritiseNameMatches(rows, "x")).toEqual(rows);
    expect(prioritiseNameMatches(rows, "")).toEqual(rows);
  });

  it("builders give each kind its names: the title, the file and its folder, the id", () => {
    const c = one(
      hit({
        provider: "fold:mai",
        path: "engram/concepts/projects/local-one.md:1-40",
        filePath: "engram/concepts/projects/local-one.md",
        rank: { title: "Example Org", description: "The Local project." },
      }),
    );
    expect(c.names).toEqual(["Example Org", "projects/local-one.md"]);
    const tool = one(
      hit({ provider: "tools", path: "telegram_send", rank: { name: "telegram_send", description: "Send." } }),
    );
    expect(tool.names).toEqual(["telegram_send"]);
  });
});
