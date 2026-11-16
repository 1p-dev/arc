/**
 * The Search gallery's stand-in gateway: the shell galleries' one (gallery-shell-gateway.ts) with `search.query`
 * answered from fixtures, so the real Search page runs with no indexer behind it. A query that holds "refund" matches
 * (one chat several times over, a second chat once, jobs, files, agents) and "pottery" matches the second chat alone; any
 * other query matches nothing, and one that holds "offline" fails, as a down indexer does. The hits the
 * answer holds follow what the page asked for: its `type`, or the chat filter the Chats tab sends. `window.__gallerySearch`
 * holds how long an answer takes (`delayMs`, from the gallery's `delay=`), so a shooter can hold the loading state open,
 * and lists the questions asked, with when. Nothing here ships; it sits outside the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

type Hit = Record<string, unknown>;

declare global {
  interface Window {
    __gallerySearch: { delayMs: number; asked: Array<{ q: string; type?: string; filter?: string; at: number }> };
  }
}

const CHAT_SETUP = "agent:main:chat-studio-refunds";
const CHAT_POTTERY = "agent:main:chat-pottery-timetable";
const NOW = Date.now();

/** The text with each match of the query wrapped in <mark>, as the indexer's `_formatted` carries it. */
function marked(text: string, q: string): string {
  const words = q.split(/\s+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return words.length ? text.replace(new RegExp(`(${words.join("|")})`, "gi"), "<mark>$1</mark>") : text;
}

function chatHit(q: string, key: string, title: string, seq: number, text: string, speaker: string, minutesAgo: number): Hit {
  return {
    id: `session_message:${key}:l:${seq}:c0`,
    type: "session_message",
    source_id: `${key}:l:${seq}`,
    session_key: key,
    session_title: title,
    title,
    body: text,
    entry_id: `entry-${key}-${seq}`,
    entry_ts: NOW - minutesAgo * 60_000,
    turn_no: seq,
    message_role: speaker === "You" ? "user" : "assistant",
    speaker: { kind: speaker === "You" ? "operator" : "agent", label: speaker, agent_id: "main", untrusted: false },
    _formatted: { title: marked(title, q), session_title: marked(title, q), body: marked(text, q) },
  };
}

function entityHit(q: string, type: string, id: string, title: string, body: string, extra: Hit = {}): Hit {
  return {
    id: `${type}:${id}`,
    type,
    source_id: id,
    title,
    body,
    updated_at: new Date(NOW - 3 * 3_600_000).toISOString(),
    _formatted: { title: marked(title, q), body: marked(body, q) },
    ...extra,
  };
}

function matches(q: string): Hit[][] {
  const refunds = (seq: number, text: string, speaker: string, minutesAgo: number) =>
    chatHit(q, CHAT_SETUP, "Studio booking refunds", seq, text, speaker, minutesAgo);
  const chatA = [
    refunds(3, "A customer asked for a refund after cancelling the Wednesday taster. Is the refund due in full?", "You", 42),
    refunds(4, "The refund policy gives a full refund up to 48 hours before the class, and half after that.", "Mai", 41),
    refunds(7, "I drafted a reply that explains the refund and offers a place in the next taster.", "Mai", 36),
    refunds(9, "Send the refund today and note it in the bookings sheet.", "You", 30),
    refunds(12, "The refund went out this morning; the bookings sheet is up to date.", "Mai", 12),
  ];
  const chatB = [chatHit(q, CHAT_POTTERY, "Pottery studio timetable", 5, "Refund requests for the Thursday class go to Ada.", "Mai", 60 * 26)];
  const jobs = [
    entityHit(q, "job", "job-refunds", "Refund the cancelled tasters", "Work through each cancelled taster booking and refund it.", { job_id: "job-refunds" }),
    entityHit(q, "job", "job-policy", "Write the refund policy", "A one page refund policy for the studio's website.", { job_id: "job-policy" }),
    entityHit(q, "job", "job-audit", "Audit last quarter's refunds", "Check every refund against its booking.", { job_id: "job-audit" }),
  ];
  const files = [
    entityHit(q, "workspace_file", "ws-1:refund-policy.md", "refund-policy.md", "Full refund up to 48 hours before the class; half after that.", { workspace_id: "ws-1", workspace_path: "refund-policy.md" }),
    entityHit(q, "workspace_file", "ws-1:refunds-2026.csv", "refunds-2026.csv", "date, booking, amount, refund", { workspace_id: "ws-1", workspace_path: "refunds-2026.csv" }),
  ];
  const agents = [
    entityHit(q, "agent", "scout", "Scout", "Handles refund requests and the bookings inbox.", { agent_id: "scout" }),
    entityHit(q, "agent", "main", "Mai", "The studio's everyday assistant, including refunds.", { agent_id: "main" }),
  ];
  return [chatA, chatB, jobs, files, agents];
}

/** The hits the page's question gets: by `type`, or by the chat filter the Chats tab sends, else all of them. */
function answerHits(q: string, type: string | undefined, filter: string | undefined): Hit[] {
  const [chatA, chatB, jobs, files, agents] = matches(q);
  // "pottery" is in one chat only: the tabs of every other kind have nothing for it.
  if (/pottery/i.test(q)) return type ? [] : chatB;
  if (!/refund/i.test(q)) return [];
  if (type === "job") return jobs;
  if (type === "workspace_file") return files;
  if (type === "agent") return agents;
  if (filter?.includes('type = "session"')) return [...chatA, ...chatB];
  return [chatA[0], jobs[0], chatA[1], files[0], chatA[2], chatA[3], chatA[4], chatB[0], jobs[1], agents[0], jobs[2], files[1]];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The shell gallery's gateway, answering `search.query` from the fixtures after `window.__gallerySearch.delayMs`. */
export function createSearchGateway(delayMs: number): GatewayClient {
  window.__gallerySearch = { delayMs, asked: [] };
  const gateway = createShellGateway() as unknown as { request: (method: string, params?: Record<string, unknown>) => Promise<ResponseFrame> };
  const shell = gateway.request.bind(gateway);
  gateway.request = async (method, params = {}) => {
    if (method !== "search.query") return shell(method, params);
    const q = String(params.q ?? "");
    const type = typeof params.type === "string" ? params.type : undefined;
    const filter = typeof params.filter === "string" ? params.filter : undefined;
    window.__gallerySearch.asked.push({ q, type, filter, at: performance.now() });
    await sleep(window.__gallerySearch.delayMs);
    // A query that holds "offline" fails as a down indexer does.
    if (/offline/i.test(q)) return { type: "res", id: method, ok: false, error: { code: "search_query_failed", message: "Search service is not responding" } } as unknown as ResponseFrame;
    const hits = answerHits(q, type, filter);
    return { type: "res", id: method, ok: true, payload: { hits, query: q, processingTimeMs: 4, estimatedTotalHits: hits.length } };
  };
  return gateway as unknown as GatewayClient;
}
