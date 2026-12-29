/**
 * The shell galleries' stand-in gateway (private-repo/1p/plans/ui-shell/, Phase 3, Phase 4 and B14): the agents, projects, project
 * members, the chat pages, Trash's count, the operator's card, the site's settings, today's usage, the resources
 * snapshot and the provider accounts are fixtures; everything else answers an empty object, which every reader of the
 * shell treats as "nothing yet". With `sharing`, one chat shares: `shares.list` answers one live share bound to it,
 * with a member and the join requests waiting, so its Share control shows red (the galleries' `shared=1`). With
 * `projects`, that many more projects follow the two, so the project picker's list scrolls (the galleries'
 * `projects=<n>`). Shared by `gallery-shell.tsx` (the desktop sidebar, the corner and the chat page) and
 * `gallery-shell-phone.tsx` (the phone drawer's sidebar, `?drawer=1`).
 * Nothing here ships; it sits outside the app's entry graph.
 */
import COMPACTION_ANSWERS from "../src/test/fixtures/sessions-compaction-get.answers.json";
import type { GatewayClient } from "../src/gateway/client";
import type { ConnectionStatus, ResponseFrame } from "../src/gateway/types";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";

// The default project, which a fresh browser's scope resolves to (ProjectContext), so the row shows it.
const PROJECT_ID = DEFAULT_PROJECT_ID;
const PROJECTS = [
  {
    id: PROJECT_ID,
    name: "Default Project",
    description: "Launch planning and the studio bookings",
    avatar: { kind: "default" as const },
    createdAt: "2026-07-11T09:00:00.000Z",
    updatedAt: "2026-10-11T09:00:00.000Z",
    counts: { agent: 2, workspace: 1, memory: 4, job: 1, flow: 0, scheduled_task: 2, contact_list: 1 },
    defaultWorkspaceId: null,
  },
  {
    id: "project-garden",
    name: "Garden",
    description: null,
    avatar: { kind: "default" as const },
    createdAt: "2026-08-02T09:00:00.000Z",
    updatedAt: "2026-10-01T09:00:00.000Z",
    counts: { agent: 1, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
    defaultWorkspaceId: null,
  },
];

/** Names for the extra projects of `projects=<n>`, numbered once the list runs out. */
const EXTRA_PROJECT_NAMES = [
  "Autumn catalogue", "Bakery fit-out", "Board pack", "Brand refresh", "Client onboarding", "Community garden",
  "Conference 2027", "Customer interviews", "Grant application", "Hiring", "Insurance renewal", "Kitchen supplier",
  "Lease review", "Newsletter", "Office move", "Podcast", "Pricing study", "Recipe book", "Shop window",
  "Summer school", "Supplier audit", "Tax return", "Volunteer rota", "Website", "Wedding fair",
];

/** `count` more projects after the two, for a list long enough to scroll. */
function extraProjects(count: number): typeof PROJECTS {
  return Array.from({ length: count }, (_, index) => ({
    ...PROJECTS[1],
    id: `project-extra-${index + 1}`,
    name: EXTRA_PROJECT_NAMES[index] ?? `Project ${index + 1}`,
  }));
}

/** A pastel first-letter face, inline, as an uploaded avatar: the gallery has no `/__avatars__/` server for the generated ones. */
function face(letter: string, fill: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${fill}"/><text x="16" y="21" text-anchor="middle" font-family="Inter, sans-serif" font-size="15" font-weight="600" fill="#3f3a33">${letter}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const AGENTS = [
  { id: "main", name: "Mai", identity: { name: "Mai" } },
  { id: "scout", name: "Scout", identity: { name: "Scout", avatarUrl: face("S", "#cfe3d4") } },
  // A long name, for the agent switcher's ellipsis in the sidebar's scope row.
  { id: "books", name: "Bookkeeping and receipts assistant", identity: { name: "Bookkeeping and receipts assistant", avatarUrl: face("B", "#e8d9c4") } },
];

/** The start of each chat's last reply, for the second line of its row; the last chat has none. */
const CHAT_REPLIES: Record<number, string> = {
  1: "Booked for two on Wednesday at seven.",
  2: "The winter timetable is in the shared folder, with both evening classes.",
  3: "Three nights near the river, and flights that land at nine.",
  4: "Four decisions and two open questions, all in the notes.",
  5: "Classes are up on last quarter; the shop is level.",
  6: "Two novels and the book on glazes.",
  7: "Raised beds by the wall, then the herbs.",
  8: "The plumber comes on Thursday at ten.",
};

/** A chat row as `sidebar.chats.list` returns it, `hoursAgo` back from load. */
function chat(n: number, title: string, hoursAgo: number, extra: { isPinned?: boolean; unread?: boolean; agentId?: string } = {}) {
  const at = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  return {
    sessionKey: `agent:${extra.agentId ?? "main"}:chat-${n}`,
    sessionId: `s-${n}`,
    agentId: extra.agentId ?? "main",
    projectId: PROJECT_ID,
    title,
    kind: "direct",
    isPinned: extra.isPinned ?? false,
    pinLabel: null,
    unread: extra.unread ?? false,
    updatedAt: at,
    lastTextAt: at,
    lastText: null,
    lastOperatorAt: at,
    lastReply: CHAT_REPLIES[n] ?? null,
  };
}

type ChatRow = ReturnType<typeof chat>;

/** The galleries' `pictures=1`: chats with a picture of their own and several agents, one of them unread. */
const CHAT_PICTURES: Record<number, Record<string, unknown>> = {
  1: { avatarKind: "icon", avatarValue: "lucide:brain" },
  2: { agentCount: 3, unreadAgentCount: 2 },
  3: { avatarKind: "image", avatarValue: "gallery" },
  4: { avatarKind: "icon", avatarValue: "lucide:briefcase", agentCount: 2, unread: true, unreadAgentCount: 1 },
  5: { agentCount: 4 },
};

/** The mock's list: a pinned chat, today's, yesterday's and older ones, one unread. */
const ALL_CHATS: ChatRow[] = [
  chat(1, "Wednesday taster booking", 30, { isPinned: true }),
  chat(2, "Pottery studio timetable", 1, { unread: true }),
  chat(3, "Trip to Lisbon in March", 3),
  chat(4, "Notes from the Tuesday call", 6, { agentId: "scout" }),
  chat(5, "Quarterly numbers", 27),
  chat(6, "Reading list for the holiday", 31),
  chat(7, "Garden plan", 80),
  chat(8, "Kitchen tap replacement", 120),
  chat(9, "Birthday ideas", 200),
];

/** A line from each chat, for the sidebar's chat search to match and show as its snippet. */
const CHAT_LINES: Record<number, string[]> = {
  1: ["The studio has the wheel free on Wednesday evenings", "Booked the taster for two at the studio"],
  2: ["Studio opening hours change in the winter term", "The studio closes at six on Fridays"],
  3: ["A studio flat near the river, three nights", "Flights land at nine in the morning"],
  4: ["Agreed to move the studio launch to next month"],
  5: ["Revenue up on the studio classes this quarter"],
  6: ["Two novels and the book on studio pottery"],
  7: ["Raised beds by the studio wall"],
  8: ["The plumber can come on Thursday"],
  9: ["A pottery class at the studio as a present"],
};

/** Every case of `needle` in `text` wrapped in `<mark>`, as the search index highlights it. */
function mark(text: string, needle: string): string {
  if (!needle) return text;
  return text.replace(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), (found) => `<mark>${found}</mark>`);
}

/**
 * `search.query` over the fixtures, as the index answers the sidebar's chat search: a chat's title hit and each of
 * its matching lines as hits of their own, so one chat comes back more than once and the panel's fold shows; the
 * agent clause of the filter narrows it as the index would.
 */
function searchAnswer(params: Record<string, unknown>, chats: ChatRow[]) {
  const q = String(params.q ?? "").trim().toLowerCase();
  const agent = /agent_id = "([^"]+)"/.exec(String(params.filter ?? ""))?.[1] ?? null;
  const hits: unknown[] = [];
  for (const row of chats) {
    if (!q || (agent !== null && row.agentId !== agent)) continue;
    const n = Number(row.sessionKey.split("-").at(-1));
    const lines = (CHAT_LINES[n] ?? []).filter((line) => line.toLowerCase().includes(q));
    lines.forEach((line, index) => hits.push({
      id: `${row.sessionKey}#${index}`,
      type: "session_message",
      source_id: `${row.sessionKey}#${index}`,
      session_key: row.sessionKey,
      session_title: row.title,
      agent_id: row.agentId,
      title: row.title,
      body: line,
      _formatted: { body: mark(line, q), session_title: mark(row.title, q) },
    }));
    if (row.title.toLowerCase().includes(q)) {
      hits.push({ id: row.sessionKey, type: "session", source_id: row.sessionKey, session_key: row.sessionKey, title: row.title, body: "", agent_id: row.agentId });
    }
  }
  return { hits, query: q, processingTimeMs: 3 };
}

function resourceSnapshot() {
  return {
    v: 1,
    atMs: Date.now(),
    state: "ok",
    sampleIntervalMs: 10_000,
    cgroupMode: "v2",
    memory: {
      currentBytes: 2_300_000_000,
      workingSetBytes: 2_100_000_000,
      limitBytes: 6_200_000_000,
      fraction: 0.34,
    },
    cpu: { percent: 12.2, throttledPercent: 0, cpuLimit: 2 },
    activity: { activeTasks: 3, queuedTasks: 0 },
    topProcesses: [{ pid: 51, ppid: 1, name: "chrome", rssBytes: 180_000_000 }],
    projectedMsToLimit: null,
    disk: {
      state: "ok",
      atMs: Date.now(),
      fraction: 0.42,
      mounts: [{ path: "/data/state", label: "state", totalBytes: 20_000_000_000, freeBytes: 11_600_000_000, fraction: 0.42 }],
    },
  };
}

/** A chat that shares (`createShellGateway({ sharing })`): its session key and the join requests waiting. */
export type GallerySharing = { sessionKey: string; pendingRequests: number };

/** One live share of the chat's files, as core's `shares.list` answers it, owned here with one member joined. */
function shareRowFor({ sessionKey, pendingRequests }: GallerySharing) {
  const member = (participantId: string, name: string, self: boolean) => ({
    participantId,
    senderKey: `key-${participantId}`,
    displayName: name,
    installation: `${name}'s Player One`,
    agentName: self ? "Mai" : "Atlas",
    host: self ? "mai.example" : "jake.example",
    isOwner: self,
    isSelf: self,
    joinedAt: Date.now() - 86_400_000,
    lastActiveAt: null,
    presence: "idle",
    avatarUrl: null,
    reached: true,
  });
  return {
    shareId: "11111111-1111-4111-8111-111111111111",
    kind: "files",
    role: "owner",
    state: "active",
    name: "Studio timetable",
    sessionKey,
    askedFromSessionKey: null,
    agentId: "main",
    ownerDisplayName: "Ada Example",
    ownerInstallation: "Mai",
    ownerHost: "mai.example",
    expiresAt: null,
    hasLink: true,
    showPresence: true,
    members: [member("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Ada", true), member("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Jake", false)],
    documents: [],
    pendingRequests,
    rev: 1,
    createdAt: Date.now() - 86_400_000,
  };
}

/** What each read answers over the chat list `CHATS`; anything else is `{}`. */
/**
 * What the bell shows (`createShellGateway({ bell })`): a provider signed out, which turns it red, a notice, and
 * questions an agent asked the operator (one with choices and its context line; two adds one built to break a row).
 */
export interface GalleryBell {
  alert: boolean;
  notices: boolean;
  questions?: number;
}

/** The provider issue of `bell.alert`: the first subscription account signed out, as a real expiry reports it. */
function signedOutIssue() {
  return {
    profileId: "anthropic:default",
    provider: "anthropic",
    label: "default",
    reason: "auth",
    severity: "error",
    title: "Signed out",
    message: "This account's sign-in has expired.",
    action: "reconnect",
    actionLabel: "Reconnect",
    attention: true,
    credentialType: "oauth",
    source: "oauth_refresh",
  };
}

/** The notice of `bell.notices`: news from an agent, read only, as operator_notify leaves it. */
function galleryNotice() {
  return {
    id: "notice-1",
    token: "token-notice-1", // secret-scan-ok: the fixture request's reply id
    question: "The nightly build is green and the release notes are drafted.",
    source: { kind: "agent", agentId: "main" },
    urgency: "normal",
    channels: ["in-app"],
    status: "cancelled",
    cancelReason: "notify_only",
    expectReply: false,
    unread: true,
    createdAt: new Date(Date.now() - 12 * 60_000).toISOString(),
  };
}

/** The questions of `bell.questions`: pending, expecting a reply, as `operator.ask` leaves them. */
function galleryQuestions(count: number) {
  // A real request's payload, read from a gateway and given at run time (`BELL_PAYLOAD_FILE` in the bell's shooter), so
  // a shot shows exactly the card an agent filed. Never committed: it is a real arc's data.
  const given = (globalThis as { __galleryBellQuestions?: unknown }).__galleryBellQuestions;
  if (count > 0 && Array.isArray(given)) return given;
  const asked = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const questions = [
    {
      id: "question-1",
      token: "token-question-1", // secret-scan-ok: the fixture request's reply id
      question: "Merge #178 into main?",
      context: "I recommend Merge: Hawk checked it on afl and all 41 files pass. With no answer by 22:00 I hold it, so the tenant roll waits until tomorrow.",
      options: ["Merge", "Hold"],
      explainable: true,
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:main" },
      urgency: "normal",
      channels: ["telegram", "in-app"],
      status: "pending",
      createdAt: asked(4),
    },
    {
      id: "question-2",
      token: "token-question-2", // secret-scan-ok: the fixture request's reply id
      question: '<b>Ship</b> **now**? <img src=x onerror="alert(1)">',
      context: `<i>I recommend waiting.</i> **No answer** means nothing ships. ${"x".repeat(90)}`,
      options: ["Ship", "Wait"],
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:main" },
      urgency: "normal",
      channels: ["in-app"],
      status: "pending",
      createdAt: asked(9),
    },
    {
      id: "question-3",
      token: "token-question-3", // secret-scan-ok: the fixture request's reply id
      question: "Send the updated draft to **Alex's team**?",
      context:
        "**Recommendation:** send it, signed \"Mai (Frank's Assistant)\".\n\nWhat changed since 23 Nov:\n- two points dropped\n- a shorter introduction\n\nThe draft: https://github.com/example-org/company-records/blob/main/company/drafts/review.md\n\nWith no answer it stays a draft.",
      // Five choices and the asker's recommendation (A-1126-29): it shows first, two more beside it, "2 more" the rest.
      options: ["Changes (I'll say)", "Hold it", "Send it", "Send to Alex only", "Ask Sam first"],
      recommendation: "Send it",
      explainable: true,
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:main" },
      urgency: "normal",
      channels: ["in-app"],
      status: "pending",
      createdAt: asked(14),
    },
  ];
  // The third, written as a good card is, comes first, so the bell's shots show it without scrolling.
  if (count >= 3) return [questions[2], questions[0], questions[1]];
  return questions.slice(0, Math.max(0, Math.min(count, questions.length)));
}

/**
 * The chat's compaction read for the end-of-chat cache line (A-1126-39, A-1127-03), from the page's `cache=` parameter.
 * Where idle summarising is at work: `summarising` (its check armed 10 minutes from now), `summarised` (the timer
 * compacted the chat 15 minutes ago, after its last request) and `under` (at work but under its threshold, so no check
 * is armed and no line shows). Where it is off, the cold line on a chat of 250k tokens: `countdown` (5m left of an
 * hour's cache), `seconds` (1m30s left) and `quiet` (gone cold); `small` is the countdown's moment on a chat of 120k,
 * which shows no line. A real answer the runtime gave (`src/test/fixtures/sessions-compaction-get.answers.json`) with
 * its idle block set to match. With no `cache=` the read answers as before, with nothing the page can read.
 */
function galleryCompactionRead(): unknown {
  const cache = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("cache");
  const elapsedMin = { countdown: 54, seconds: 57.5, quiet: 70, small: 54, summarising: 44, summarised: 70, under: 70 }[cache ?? ""];
  if (elapsedMin === undefined) return {};
  const now = Date.now();
  const startedAt = now - elapsedMin * 60_000;
  const atWork = cache === "summarising" || cache === "summarised" || cache === "under";
  const answer = structuredClone(COMPACTION_ANSWERS.plain) as Record<string, unknown>;
  const { nextCheck: _armed, lastCheck: _checked, ...idle } = answer.idle as Record<string, unknown>;
  answer.idle = {
    ...idle,
    applies: atWork,
    reason: atWork ? undefined : "off",
    cacheLifetime: 3_600_000,
    lastRequest: {
      startedAt,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      promptTokens: cache === "small" ? 120_000 : cache === "under" ? 400_000 : 250_000, // secret-scan-ok -- token count
    },
    ...(cache === "summarising" ? { nextCheck: { at: startedAt + 54 * 60_000, lastRequestStartedAt: startedAt } } : {}),
    ...(cache === "summarised" ? { lastCheck: { at: now - 15 * 60_000, outcome: "compacted" } } : {}),
  };
  return answer;
}

function answer(
  method: string,
  params: Record<string, unknown>,
  CHATS: ChatRow[],
  sharing: GallerySharing | null,
  projects: typeof PROJECTS,
  bell: GalleryBell,
): unknown {
  switch (method) {
    case "sessions.compaction.get":
      return galleryCompactionRead();
    case "operator.explainRequest":
      // Not an answer: the question stays. The next read would carry explainRequestedAt; the card says it at once.
      return { ok: true, explained: true };
    case "operator.listRequests":
      if (params.unreadNotices) return { requests: bell.notices ? [galleryNotice()] : [] };
      return { requests: params.status === "pending" ? galleryQuestions(bell.questions ?? 0) : [] };
    case "shares.list":
      // Only the chat that shares has any; the store reads one chat at a time.
      return { ok: true, shares: sharing && params.sessionKey === sharing.sessionKey ? [shareRowFor(sharing)] : [] };
    case "shares.requests.list":
      return { ok: true, requests: [] };
    case "agents.list":
      return { agents: AGENTS, defaultId: "main" };
    case "agents.profiles":
      return { profiles: [] };
    case "routing.get":
      return { table: {} };
    case "agent-tags.bulk":
      return { agentTags: {} };
    case "agent.sandbox.list":
      return { sandboxed: [] };
    case "project.list":
      return { projects, pinnedProjectIds: [] };
    case "project.members.list":
      return { entityIds: AGENTS.map((a) => a.id), linkedEntityIds: AGENTS.map((a) => a.id) };
    case "sidebar.chats.list": {
      // One page, no folders: the cursor page is empty, a folder page too.
      if (params.cursor || params.folder) return { sessions: [], nextCursor: null };
      const agentId = typeof params.agentId === "string" ? params.agentId : null;
      const pinned = params.pinnedOnly === true;
      const sessions = CHATS.filter((row) => row.isPinned === pinned && (agentId === null || row.agentId === agentId)
        && (params.unreadState === undefined || row.unread === (params.unreadState === "unread")));
      return { sessions, nextCursor: null, folderStats: [], folderPages: [] };
    }
    case "orchestration.events.cursor":
      return { cursor: 0 };
    case "sidebar.chats.get":
      return { session: CHATS.find((row) => row.sessionKey === params.sessionKey) ?? null };
    case "session_index.list": {
      const agentId = typeof params.agentId === "string" ? params.agentId : null;
      const pinned = params.isPinned === true;
      const sessions = CHATS.filter((row) => (pinned ? row.isPinned : true) && (agentId === null || row.agentId === agentId));
      return { sessions, total: sessions.length };
    }
    case "sidebar.chats.unread_summary": {
      const unread = CHATS.filter((row) => row.unread && (!params.agentId || row.agentId === params.agentId)).length;
      return { all: unread, byProject: unread > 0 ? { [PROJECT_ID]: unread } : {} };
    }
    case "session_index.mark_all_read": {
      const projectId = typeof params.projectId === "string" ? params.projectId : null;
      const agentId = typeof params.agentId === "string" ? params.agentId : null;
      const kinds = Array.isArray(params.kinds) ? params.kinds : null;
      const matches = CHATS.filter((row) => row.unread
        && (projectId === null || row.projectId === projectId)
        && (agentId === null || row.agentId === agentId)
        && (kinds === null || kinds.includes("chat")));
      if (!params.dryRun) {
        for (const row of matches) Object.assign(row, { unread: false, unreadAgentCount: 0 });
      }
      return { count: matches.length };
    }
    case "project.avatar.icons.search":
      return { icons: [] };
    case "trash.count":
      return { count: 3 };
    case "search.query":
      return searchAnswer(params, CHATS);
    case "contacts.operator.get":
      return {
        identity: { contactId: "contact-ada", handle: "ada", displayName: "Ada Example", name: "Ada Example", description: "Operator" },
      };
    case "site.settings.get":
      return { settings: { siteName: "Player One", siteDescription: "AI agent orchestration platform" } };
    case "usage.summary":
      return {
        totals: { input: 820_000, output: 380_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_200_000, totalCost: 4.2 },
        daily: [],
        byModel: [],
        byAgent: [],
        messages: { total: 212, user: 96, assistant: 116, toolCalls: 44, errors: 0 },
      };
    case "system.resources.status":
      return {
        available: true,
        stale: false,
        agentsRunning: 3,
        snapshot: resourceSnapshot(),
        browser: { sessions: [], recentReleases: [], profiles: [], processes: { available: false, count: 0, privateBytes: 0, measuredCount: 0 } },
        execReservations: { reservationCount: 0, activeReservedBytes: 0, reservations: [], reconciliation: { checkedAtMs: Date.now(), released: [] } },
      };
    case "system.resources.history":
      return { resolution: 0, samples: [] };
    case "flow.runs.list":
      return { runs: [], total: 0 };
    case "ui.prefs.get":
      return { prefs: {} };
    case "providers.health":
      return { updatedAt: Date.now(), issues: bell.alert ? [signedOutIssue()] : [] };
    case "usage.status":
      return { updatedAt: Date.now(), providers: [] };
    case "onboard.status":
      // Two subscription accounts and a local model server, so the corner's provider segment reads "3 ok" as an
      // instance with providers does, rather than a bare 0. `headerChipMode` is what gives each its tile; without it none
      // is counted and none can raise `alert=1`.
      return {
        providers: [
          {
            id: "anthropic:default",
            provider: "anthropic",
            type: "oauth",
            headerChipMode: "usage",
            account: { provider: "anthropic", profileSource: "oauth", email: "ada@example.com", planLabel: "Max", fetchedAt: Date.now() },
          },
          {
            id: "openai-codex:default",
            provider: "openai-codex",
            type: "oauth",
            headerChipMode: "usage",
            account: { provider: "openai-codex", profileSource: "oauth", email: "ada@example.com", planLabel: "Pro", fetchedAt: Date.now() },
          },
          { id: "ollama:default", provider: "ollama", type: "api_key", headerChipMode: "token-count" },
        ],
        accountOrder: {},
      };
    case "permission.request.list":
      return { requests: [] };
    case "debug.session.tokenUsage":
      return { windows: [] };
    default:
      return {};
  }
}

/** The connected gateway the shell reads from: answers from the fixtures, never a socket. */
class FakeGateway {
  readonly status: ConnectionStatus = "connected";
  readonly error: string | null = null;
  readonly snapshot = null;
  readonly serverInfo = null;
  readonly token = "";
  readonly httpBaseUrl = "";
  readonly features = {
    methods: [
      "project.list",
      "project.pin.set",
      "project.members.list",
      "sidebar.chats.list",
      "sidebar.chats.get",
      "session_index.list",
      "system.resources.status",
      "system.resources.history",
      "usage.summary",
      "trash.count",
    ],
    events: ["system.resources.pressure", "projects.updated", "agents.updated", "session_index.updated"],
  };
  private readonly subs = new Map<string, Set<(payload: unknown) => void>>();
  private readonly events: Array<Record<string, unknown> & { seq: number }> = [];

  constructor(
    private readonly chats: ChatRow[],
    private readonly sharing: GallerySharing | null,
    private readonly projects: typeof PROJECTS,
    private readonly bell: GalleryBell,
    countsUnread: boolean,
  ) {
    if (countsUnread) this.features.methods.push("sidebar.chats.unread_summary");
  }

  /** The person writes in a chat, a new one when `title` is given, and its agent answers: the event stream tells it. */
  say(n: number, lastReply: string, title?: string): void {
    const at = new Date().toISOString();
    if (title) this.chats.unshift(chat(n, title, 0));
    const row = this.chats.find((candidate) => candidate.sessionId === `s-${n}`);
    if (!row) return;
    Object.assign(row, { lastReply, lastTextAt: at, lastOperatorAt: at, updatedAt: at });
    this.chats.sort((a, b) => b.lastTextAt.localeCompare(a.lastTextAt));
    this.events.push({
      seq: this.events.length + 1,
      type: "session_index.updated",
      entityId: row.sessionKey,
      payload: { action: "operator_message", agentId: row.agentId },
    });
  }

  private setPicture(id: string, params: Record<string, unknown>): ResponseFrame {
    const row = this.chats.find((candidate) => candidate.sessionKey === params.sessionKey);
    if (!row) return { type: "res", id, ok: false, error: { code: "INVALID_REQUEST", message: "There is no such chat." } };
    const { kind, value } = params.picture as { kind: string; value?: string };
    const picture = { avatarKind: kind, avatarValue: kind === "image" ? "gallery" : value ?? null };
    Object.assign(row, picture);
    this.events.push({ seq: this.events.length + 1, type: "session_index.updated", entityId: row.sessionKey, payload: { action: "picture" } });
    return { type: "res", id, ok: true, payload: { ok: true, ...picture } };
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<ResponseFrame> {
    if (method === "orchestration.events.since") {
      const events = this.events.filter((event) => event.seq > Number(params.cursor ?? 0));
      return { type: "res", id: method, ok: true, payload: { events, nextCursor: this.events.length } };
    }
    if (method === "sidebar.chats.set_picture") return this.setPicture(method, params);
    return { type: "res", id: method, ok: true, payload: answer(method, params, this.chats, this.sharing, this.projects, this.bell) };
  }

  on(event: string, handler: (payload: unknown) => void): () => void {
    let handlers = this.subs.get(event);
    if (!handlers) {
      handlers = new Set();
      this.subs.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  }

  onStatus(): () => void {
    return () => undefined;
  }

  connect(): void {}
  disconnect(): void {}
  retryPairing(): void {}
  async signedUrl(url: string): Promise<string> {
    return url;
  }
}

/**
 * A connected stand-in gateway; `chats: false` gives the empty chat list (the first-run look), `sharing` one chat that
 * shares, `projects` that many more projects after the two, `bell` a provider alert and a notice for the bell,
 * `newerChats` that many chats from the last minutes above the others, `pictures` chats with a picture and several agents, and the unread counts.
 */
export function createShellGateway(
  {
    chats = true,
    sharing = null,
    projects = 0,
    bell = { alert: false, notices: false },
    newerChats = 0,
    pictures = false,
  }: { chats?: boolean; newerChats?: number; pictures?: boolean; sharing?: GallerySharing | null; projects?: number; bell?: GalleryBell } = {},
): GatewayClient {
  const newer = Array.from({ length: newerChats }, (_, index) => chat(101 + index, `Newer chat ${index + 1}`, (index + 1) / 60));
  return new FakeGateway(chats ? [...newer, ...ALL_CHATS].map((row) => ({ ...row, ...(pictures ? CHAT_PICTURES[Number(row.sessionId.slice(2))] : {}) })) : [], sharing, [...PROJECTS, ...extraProjects(projects)], bell, pictures) as unknown as GatewayClient;
}

/** Lets a browser spec have messages arrive: `window.__gallerySay(chat, reply, title?)`. */
export function publishGallerySay(gateway: GatewayClient): void {
  const fake = gateway as unknown as FakeGateway;
  Object.assign(window, { __gallerySay: fake.say.bind(fake) });
}

/**
 * The galleries' `alert=1` (a provider signed out, so the bell is red), `notices=1` (a notice in the bell) and
 * `questions=<1|2|3>` (questions an agent asked the operator; the third written as a good card is, formatted).
 */
export function galleryBell(params: URLSearchParams): GalleryBell {
  return { alert: params.get("alert") === "1", notices: params.get("notices") === "1", questions: Number(params.get("questions")) || 0 };
}

/** The galleries' `projects=<n>`: how many more projects the gateway lists, up to 200. */
export function galleryExtraProjects(params: URLSearchParams): number {
  return Math.max(0, Math.min(200, Number(params.get("projects") ?? 0) || 0));
}
