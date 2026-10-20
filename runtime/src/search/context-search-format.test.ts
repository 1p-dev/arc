/**
 * Raw mode's display of full-text rows and of the Roots block (#827): a job,
 * task or workspace file shows the matched text the index returned, read the
 * way ranked mode reads it, and a Fold root is printed as something the agent
 * can use (a host path, or the read action). Pure: the rows are built from
 * index hits through the providers' own mapping.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatRowSpeaker } from "../sessions/chat-row-speaker.js";
import { CHAT_SNIPPET_LABEL, FOLD_SUMMARY_LABEL, foldRootLocations, formatResults } from "./context-search-format.js";
import {
  buildFts5Path,
  buildFts5RankFacts,
  buildFts5SessionLocator,
  buildFts5Snippet,
} from "./context-search-providers.js";
import type { FoldRootLocation, UnifiedResult } from "./context-search-shared.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A full-text row as searchFts5 maps it. */
function fts(docType: string, hit: Record<string, unknown>, path: string): UnifiedResult {
  return {
    provider: "fts5",
    type: docType,
    path,
    snippet: buildFts5Snippet(hit, docType),
    rank: buildFts5RankFacts(hit, docType),
  };
}

function render(
  results: UnifiedResult[],
  extra: {
    workspaceHeaders?: ReadonlyMap<string, readonly string[]>;
    foldRoots?: ReadonlyMap<string, FoldRootLocation>;
  } = {},
): string {
  return formatResults({
    buckets: [{ keywords: "voice", results, errors: [] }],
    results,
    skipped: [],
    elapsed: 0,
    agentId: "main",
    foldRoots: extra.foldRoots ?? new Map(),
    ...(extra.workspaceHeaders ? { workspaceHeaders: extra.workspaceHeaders } : {}),
    memoryProvenanceByFoldSlug: new Map(),
    detail: false,
  });
}

/** The snippet line under a row's path. */
function rowText(out: string, path: string): string {
  const lines = out.split("\n");
  return lines[lines.indexOf(`- ${path}`) + 1] ?? "";
}

describe("raw full-text rows show the matched text (#827)", () => {
  it("job: its title, then the matched text from just before the first match", () => {
    const row = fts(
      "job",
      {
        source_id: "job-17",
        title: "Telegram onboarding",
        body: "Walk the operator through BotFather and test a voice note.",
        _formatted: { body: "Walk the operator through BotFather and test a <mark>voice</mark> note." },
      },
      "job:job-17",
    );
    expect(rowText(render([row]), "job:job-17")).toBe(
      "  Telegram onboarding: …operator through BotFather and test a voice note.",
    );
  });

  it("job: its title alone when the index returned no matched text", () => {
    const row = fts("job", { source_id: "job-18", title: "Telegram onboarding", body: "" }, "job:job-18");
    expect(rowText(render([row]), "job:job-18")).toBe("  Telegram onboarding");
  });

  it("task: its title and the matched text, clipped to today's length, then its agent", () => {
    const long = `Run the <mark>voice</mark> note through transcription ${"and check it again ".repeat(12)}`;
    const row = fts(
      "task",
      {
        source_id: "task-4",
        agent_id: "worker-1",
        title: "Transcribe the test voice note",
        _formatted: { body: long },
      },
      "task:task-4 (job:job-17)",
    );
    const text = rowText(render([row]), "task:task-4 (job:job-17)");
    expect(
      text.startsWith("  Transcribe the test voice note: Run the voice note through transcription and check"),
    ).toBe(true);
    expect(text.endsWith("... (agent: worker-1)")).toBe(true);
    expect(text.length).toBe(2 + 160 + " (agent: worker-1)".length);
  });

  it("task: its title and agent alone when the index returned no matched text", () => {
    const row = fts(
      "task",
      { source_id: "task-5", agent_id: "worker-1", title: "Transcribe the test voice note" },
      "task:task-5 (job:job-17)",
    );
    expect(rowText(render([row]), "task:task-5 (job:job-17)")).toBe(
      "  Transcribe the test voice note (agent: worker-1)",
    );
  });

  it("workspace file: the matched text alone, without the indexer's header block", () => {
    const row = fts(
      "workspace_file",
      {
        workspace_id: "ws-1",
        workspace_path: "notes/telegram.md",
        title: "telegram.md",
        _formatted: {
          body: "notes/telegram.md\nTeam space\nteam-space\n\nThe bot answers <mark>voice</mark> notes within a minute.",
        },
      },
      "ws:ws-1 notes/telegram.md",
    );
    expect(rowText(render([row]), "ws:ws-1 notes/telegram.md")).toBe("  The bot answers voice notes within a minute.");
  });

  it("workspace file: the header is stripped with the workspace's own lines when the snippet opens inside it", () => {
    const row = fts(
      "workspace_file",
      {
        workspace_id: "ws-1",
        workspace_path: "notes/pricing.md",
        title: "pricing.md",
        _formatted: { body: "...space\nteam-space\n\nThe <mark>voice</mark> plan costs ten a month." },
      },
      "ws:ws-1 notes/pricing.md",
    );
    const out = render([row], { workspaceHeaders: new Map([["ws-1", ["Team space", "team-space"]]]) });
    expect(rowText(out, "ws:ws-1 notes/pricing.md")).toBe("  The voice plan costs ten a month.");
  });

  it("workspace file: its title when only the header matched, or nothing came back", () => {
    const headerOnly = fts(
      "workspace_file",
      {
        workspace_id: "ws-1",
        workspace_path: "notes/x.md",
        title: "x.md",
        _formatted: { body: "notes/x.md\nTeam <mark>voice</mark> space\n\nNothing here." },
      },
      "ws:ws-1 notes/x.md",
    );
    const nothing = fts(
      "workspace_file",
      { workspace_id: "ws-1", workspace_path: "notes/y.md", title: "y.md" },
      "ws:ws-1 notes/y.md",
    );
    const out = render([headerOnly, nothing]);
    expect(rowText(out, "ws:ws-1 notes/x.md")).toBe("  x.md");
    expect(rowText(out, "ws:ws-1 notes/y.md")).toBe("  y.md");
  });
});

describe("raw full-text chat rows carry one line saying they are snippets (2026-09-29)", () => {
  /** A full-text chat row as searchFts5 maps it, its chat locator included. */
  function chat(docType: string, hit: Record<string, unknown>): UnifiedResult {
    const speaker = chatRowSpeaker({
      sessionKey: String(hit.session_key),
      docType,
      role: hit.message_role as string | undefined,
      publicChat: false,
    });
    const session = buildFts5SessionLocator(hit, docType, speaker);
    return { ...fts(docType, hit, buildFts5Path(hit, docType)), ...(session ? { session } : {}) };
  }
  const message = (sessionKey: string, entryId: string, body: string) =>
    chat("session_message", {
      session_key: sessionKey,
      session_title: "Weekly review",
      agent_id: "main",
      message_role: "user",
      entry_id: entryId,
      body,
    });
  const job = fts("job", { source_id: "job-17", title: "Telegram onboarding" }, "job:job-17");

  it("opens a set with chat hits once, before the groups, however many hits and chats it holds", () => {
    const out = render([
      message("agent:main:aa:chat-a", "a-1", "we shipped the voice inbox on Monday"),
      message("agent:main:aa:chat-a", "a-2", "the voice inbox needs a retry on Tuesday"),
      message("agent:main:aa:chat-b", "b-1", "voice notes were slow again on Wednesday"),
      chat("compaction_report", {
        session_key: "agent:main:aa:chat-c",
        entry_id: "cmp-1",
        body: "Earlier: the operator asked about voice notes.",
      }),
      job,
    ]);
    expect(out.split(CHAT_SNIPPET_LABEL)).toHaveLength(2);
    expect(out.indexOf(CHAT_SNIPPET_LABEL)).toBeLessThan(out.indexOf("[fts5:job]"));
    expect(out.indexOf(CHAT_SNIPPET_LABEL)).toBeLessThan(out.indexOf("[fts5:sessions]"));
  });

  it("says the rows are cut short, names the tool that opens the chat, and the claims to hold back", () => {
    expect(CHAT_SNIPPET_LABEL).toBe(
      "Chat hits are truncated snippets of the matching messages, not the chat: open it with oc_sessions_history before quoting it or saying that is all that happened.",
    );
  });

  it("covers a chat hit the index gave no chat for, and follows the Fold line when both are there", () => {
    const orphan = chat("session_message", { message_role: "user", body: "the voice inbox shipped" });
    expect(orphan.session).toBeUndefined();
    const fold: UnifiedResult = {
      provider: "fold:team-notes",
      path: "decisions/voice.md:1-20",
      snippet: "Voice notes are transcribed with the connected speech model.",
      score: 0.7,
    };
    const out = render([fold, orphan]);
    expect(out).toContain("[fts5:session_message]");
    expect(out.split(CHAT_SNIPPET_LABEL)).toHaveLength(2);
    expect(out.indexOf(FOLD_SUMMARY_LABEL)).toBeLessThan(out.indexOf(CHAT_SNIPPET_LABEL));
  });

  it("is absent when no hit came from a chat", () => {
    expect(render([job])).not.toContain(CHAT_SNIPPET_LABEL);
  });
});

describe("raw Roots block prints what the agent can open (#827)", () => {
  const foldRow = (slug: string): UnifiedResult => ({
    provider: `fold:${slug}`,
    path: "docs/a.md:1-5",
    filePath: "docs/a.md",
    snippet: "A summary.",
  });
  const rootsOf = (out: string) => out.slice(out.indexOf("Roots (Fold file paths above are relative):"));

  it("a root this host holds is its host path", () => {
    const out = render([foldRow("docs")], { foldRoots: new Map([["docs", { kind: "local", path: "/srv/ws/docs" }]]) });
    expect(rootsOf(out)).toBe("Roots (Fold file paths above are relative):\n  [fold:docs] /srv/ws/docs");
  });

  it("a GitHub or GitLab source is its repository and branch, with the read action", () => {
    const out = render([foldRow("player-one")], {
      foldRoots: new Map([["player-one", { kind: "repo", repo: "player-one/player-one@main" }]]),
    });
    expect(rootsOf(out)).toBe(
      [
        "Roots (Fold file paths above are relative):",
        '  [fold:player-one] player-one/player-one@main: files open with context_search({ action: "read", source: "fold:player-one", path, lines })',
      ].join("\n"),
    );
  });

  it("any other root only Fold holds is the read action, never a container path", () => {
    const out = render([foldRow("scratch")], { foldRoots: new Map([["scratch", { kind: "fold-only" }]]) });
    expect(rootsOf(out)).toBe(
      [
        "Roots (Fold file paths above are relative):",
        '  [fold:scratch] files open with context_search({ action: "read", source: "fold:scratch", path, lines })',
      ].join("\n"),
    );
    expect(out).not.toContain("/data/");
  });
});

describe("foldRootLocations", () => {
  it("maps a root under the workspace prefix to the host path, a repository to repo@branch, and the rest to Fold alone", () => {
    vi.stubEnv("FOLD_WORKSPACE_PREFIX", "/data/workspaces");
    vi.stubEnv("WORKSPACE_BASE_PATH", "/home/node/.1p/workspaces");
    const roots = foldRootLocations(
      [
        { slug: "docs", config: { rootPath: "/data/workspaces/docs" } },
        {
          slug: "player-one",
          config: {
            provider: "github",
            rootPath: "/data/repos/player-one",
            remoteOwner: "player-one",
            remoteRepo: "player-one",
            remoteBranch: "main",
          },
        },
        { slug: "bare-repo", config: { provider: "gitlab", rootPath: "/data/repos/x" } },
        { slug: "elsewhere", config: { rootPath: "/data/other/place" } },
        { slug: "no-root", config: {} },
        { slug: "team-notes", config: { rootPath: "/data/memory/team-notes" } },
      ],
      new Map([["team-notes", { indexedRoot: "/home/node/.1p/memory/team-notes" }]]),
    );
    expect(Object.fromEntries(roots)).toEqual({
      docs: { kind: "local", path: "/home/node/.1p/workspaces/docs" },
      "player-one": { kind: "repo", repo: "player-one/player-one@main" },
      "bare-repo": { kind: "fold-only" },
      elsewhere: { kind: "fold-only" },
      "no-root": { kind: "fold-only" },
      "team-notes": { kind: "local", path: "/home/node/.1p/memory/team-notes" },
    });
  });
});
