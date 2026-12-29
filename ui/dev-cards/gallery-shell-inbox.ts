import type { GatewayClient } from "../src/gateway/client";

/**
 * The Inbox for the shell-frame gallery's `page=inbox` and `page=inbox-entry`: invented entries over the shared
 * stand-in gateway. They are kept out of that gateway itself, whose other galleries show an empty Inbox.
 */
export const GALLERY_INBOX_ENTRY_ID = "entry-kiln";

interface Entry {
  id: string;
  question: string;
  tagline: string;
  minutesAgo: number;
  /** What it can be answered with. None: it only tells something. */
  options?: string[];
  body?: string;
}

const ENTRIES: readonly Entry[] = [
  {
    id: GALLERY_INBOX_ENTRY_ID,
    question: "Book the kiln for Saturday's glaze firing?",
    tagline: "Two slots are left, and the class needs four hours",
    minutesAgo: 6,
    options: ["Book it", "Wait"],
    body: "The studio has two slots left on Saturday, at 10:00 and at 15:00.\n\n**I recommend the morning.** The pieces are then cool enough to collect on Sunday, and the afternoon stays free for the beginners' class.",
  },
  {
    id: "entry-flyer",
    question: "Which picture goes on the market flyer?",
    tagline: "The printer needs the file by Friday",
    minutesAgo: 48,
    options: ["The harbour", "The stalls"],
  },
  { id: "entry-seeds", question: "The seed order has arrived", tagline: "All twelve packets, nothing missing", minutesAgo: 95 },
  { id: "entry-invoice", question: "Three invoices are filed", tagline: "The totals match the bank's list", minutesAgo: 230 },
  { id: "entry-rota", question: "Next week's rota is ready to read", tagline: "Two people swapped their Tuesday", minutesAgo: 410 },
];

/** What someone else is asked, for the third tab (`others=1`). */
const OTHERS: readonly Entry[] = [
  { id: "entry-quote", question: "Can the stall be ready by nine?", tagline: "Asked of the market's office", minutesAgo: 130, options: ["Yes", "No"] },
];

function row(entry: Entry, projectId: unknown) {
  const at = new Date(Date.now() - entry.minutesAgo * 60_000).toISOString();
  return {
    id: entry.id,
    question: entry.question,
    tagline: entry.tagline,
    status: "pending",
    inboxKind: entry.options ? "question" : "notice",
    expectReply: Boolean(entry.options),
    ...(entry.options ? { options: entry.options } : {}),
    tags: [entry.options ? "kind:question" : "kind:notice"],
    source: { kind: "agent", agentId: "main", displayName: "Mai", sessionKey: "agent:main:main" },
    replyTo: "agent:main:main",
    ...(typeof projectId === "string" ? { projectId } : {}),
    createdAt: at,
    updatedAt: at,
    revision: 1,
  };
}

const MODES = ["desk:Desk", "sleep:Sleep", "travel:Travel"].map((mode) => {
  const [id, name] = mode.split(":");
  return { id, contactId: "contact-ada", name, builtIn: true, routing: {}, instructions: "", createdAt: "", updatedAt: "" };
});

function answer(method: string, params: Record<string, unknown>, others: boolean): unknown {
  switch (method) {
    case "operator.inboxList":
    case "operator.inboxListAll": {
      const entries = params.view === "history" ? [] : params.recipient === "others" ? (others ? OTHERS : []) : ENTRIES;
      const requests = entries.map((entry) => row(entry, params.projectId));
      return { requests, hasMore: false, nextCursor: null, counts: { total: requests.length, unread: 0 } };
    }
    case "operator.inboxThread":
    case "operator.inboxThreadAll": {
      const entry = ENTRIES.find((one) => one.id === params.id) ?? ENTRIES[0];
      return {
        id: entry.id,
        revision: 1,
        unread: false,
        body: { markdown: entry.body ?? entry.tagline },
        messages: [],
        replyTarget: { agentId: "main", agentName: "Mai", live: true },
        request: row(entry, undefined),
      };
    }
    case "operator.markNoticesRead":
      return { ok: true, marked: 0, skipped: [] };
    case "contacts.modes.list":
      return {
        contactId: "contact-ada",
        modes: MODES,
        active: { contactId: "contact-ada", modeId: "desk", modeName: "Desk", setBy: { kind: "operator" }, setAt: "2026-12-23T08:00:00.000Z" },
      };
    default:
      return undefined;
  }
}

/** The same gateway with an Inbox in it, and with `others` something that waits on someone else. */
export function withGalleryInbox(gateway: GatewayClient, others: boolean): GatewayClient {
  const request = gateway.request.bind(gateway) as (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  return Object.assign(gateway, {
    request: async (method: string, params: Record<string, unknown> = {}) => {
      const payload = answer(method, params, others);
      return payload === undefined ? request(method, params) : { type: "res", id: method, ok: true, payload };
    },
  }) as unknown as GatewayClient;
}
