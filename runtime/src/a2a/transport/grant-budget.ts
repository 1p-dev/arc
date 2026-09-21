/**
 * What one approved peer may spend on the host, per grant.
 *
 * A human approved this peer to talk to one published agent. That is not the
 * same as approving it to spend the host's model budget, storage and file
 * descriptors without bound, and nothing anywhere enforced the difference: one
 * peer could send N messages with N fresh `contextId`s and get N chats, N
 * session-input rows and N model turns on the host, each with an SSE stream
 * polling the transcript every 750 ms for up to ten minutes. Found by the
 * independent review of section 02 chunk B (F6).
 *
 * WHY HERE AND NOT AT THE ROUTE. The route's limiter counts REFUSALS by
 * address, which is the right shape for a stranger and the wrong one for a
 * peer: this budget is about work accepted on behalf of an identity a person
 * approved, so it is keyed on the grant and checked where the grant is known.
 * The two do not overlap -- a caller that trips this one was authorised.
 *
 * THE NUMBERS, AND WHERE THEY COME FROM. Each is a measured cost, not a round
 * number picked for looking safe.
 *
 *   openConversations 64       each open conversation is a chat record, a
 *                              transcript file, a catalogue row and a project
 *                              assignment on the host, created at admission and
 *                              kept until the grant is revoked. A real
 *                              conversation between two instances uses ONE
 *                              (the paired end-to-end runs use one per
 *                              scenario), so this is two orders of magnitude
 *                              above observed use and still a bounded number of
 *                              files per peer.
 *   concurrentStreams 4        each open stream is one `readTranscriptTailBranch`
 *                              of the chat's active branch every 750 ms for up
 *                              to ten minutes: 800 bounded tail reads, each a
 *                              64 KiB first window grown only as far as the walk
 *                              needs. Four is 5.3 reads a second per grant, and
 *                              a peer has no legitimate reason to hold more
 *                              than one per conversation it is waiting on.
 *   newConversationsPerMinute 6  a conversation is opened by a person on the
 *                              other instance deciding to start one. Six a
 *                              minute is faster than anybody types and slower
 *                              than any loop.
 *   turnsPerMinute 30          one accepted turn is one model call on the host,
 *                              which is the host's money. Thirty a minute is
 *                              above anything a person drives and well under a
 *                              runaway exchange, which the causal-hop bound
 *                              stops at 100 in any case.
 *   concurrentFileTransfers 2  a file transfer costs a file descriptor and one
 *                              verified chunk of resident memory per request on
 *                              the serving side, and the same descriptor plus a
 *                              partial file on the receiving side. The content
 *                              route already caps two per SHARE
 *                              (`A2A_CONTENT_MAX_CONCURRENT_PER_GRANT`), and
 *                              that is the gap section 03 chunk A recorded and
 *                              could not close from where it stood: a peer
 *                              holding N shares can run 2N transfers, so the
 *                              per-share cap bounds nothing instance-wide. Two,
 *                              for the same reason the per-share number is two
 *                              -- the downloader is sequential by contract, so
 *                              one transfer is the legitimate case and the
 *                              second exists only so a resume may overlap the
 *                              request it replaces while that socket dies.
 *
 * WHY IT IS ITS OWN COUNTER AND NOT `concurrentStreams`. Chunk A's note names
 * the reason: a stream slot is measured against transcript-tail reads and model
 * turns, and a download's cost is a descriptor and a buffer. Sharing one counter
 * would let a peer's file transfers starve its own conversation's streams, which
 * is a worse failure than either cap firing.
 *
 * WHY NOT `gateway/auth-rate-limit.ts`. It was the first choice, and the reason
 * it was rejected has since been FIXED at that module rather than worked
 * around here: every key it took used to be resolved as an IP address and
 * anything that was not one collapsed to the literal "unknown", so a uuid grant
 * id would have put every grant on the instance in one bucket. It now takes an
 * identity as itself (`RateLimitSubject`), which is what the A2A route's peer
 * key uses, so that objection no longer stands and this docstring no longer
 * claims it does.
 *
 * What still stands is the shape. That limiter is ONE counter with one
 * threshold, one sliding window and a lockout, built for "too many failed
 * credentials". This is four bounds of three different shapes -- a durable
 * count the store owns, a live slot count, and two sliding windows with no
 * lockout at all -- over work that was ACCEPTED rather than refused. Expressing
 * that as four limiter instances with four scopes would be more code than the
 * twenty lines below and would still not hold a slot.
 */

export const A2A_GRANT_BUDGET = {
  openConversations: 64,
  concurrentStreams: 4,
  newConversationsPerMinute: 6,
  turnsPerMinute: 30,
  concurrentFileTransfers: 2,
  /** The window both per-minute bounds slide over, and their cooldown. */
  windowMs: 60_000,
} as const;

/**
 * Refused with the reason for the log line. The peer gets a token and never
 * the sentence, exactly as everywhere else on this surface.
 */
export type A2aGrantBudgetDecision = { ok: true } | { ok: false; detail: string };

/**
 * A sliding window per grant, with no timer of its own.
 *
 * Pruned where it is read, which is enough: an entry only exists for a grant
 * that sent something, and the next thing that grant sends drops whatever has
 * fallen out of the window. A grant that stops sending leaves at most one
 * small array behind until the process restarts or the map is reset.
 */
type Window = Map<string, number[]>;

const conversationWindow: Window = new Map();
const turnWindow: Window = new Map();
const openStreams = new Map<string, number>();
const openFileTransfers = new Map<string, number>();

function withinWindow(window: Window, key: string, limit: number, now: () => number): boolean {
  const at = now();
  const cutoff = at - A2A_GRANT_BUDGET.windowMs;
  const recent = (window.get(key) ?? []).filter((stamp) => stamp > cutoff);
  if (recent.length >= limit) {
    window.set(key, recent);
    return false;
  }
  recent.push(at);
  window.set(key, recent);
  return true;
}

/**
 * May this grant open another conversation?
 *
 * Two bounds, and the durable one is checked first because it is the one a
 * restart does not forget. `openConversations` is supplied by the caller
 * rather than read here, so this module counts and the handler keeps the store
 * reads it already has.
 */
export function admitA2aGrantConversation(params: {
  grantId: string;
  openConversations: number;
  now?: () => number;
}): A2aGrantBudgetDecision {
  const now = params.now ?? Date.now;
  if (params.openConversations >= A2A_GRANT_BUDGET.openConversations) {
    return {
      ok: false,
      detail: `${params.openConversations} open conversations, limit ${A2A_GRANT_BUDGET.openConversations}`,
    };
  }
  if (!withinWindow(conversationWindow, params.grantId, A2A_GRANT_BUDGET.newConversationsPerMinute, now)) {
    return { ok: false, detail: `more than ${A2A_GRANT_BUDGET.newConversationsPerMinute} new conversations a minute` };
  }
  return { ok: true };
}

/** May this grant start another turn on the host? */
export function admitA2aGrantTurn(grantId: string, now: () => number = Date.now): A2aGrantBudgetDecision {
  if (!withinWindow(turnWindow, grantId, A2A_GRANT_BUDGET.turnsPerMinute, now)) {
    return { ok: false, detail: `more than ${A2A_GRANT_BUDGET.turnsPerMinute} turns a minute` };
  }
  return { ok: true };
}

/**
 * Take a streaming slot, or refuse.
 *
 * The release is handed back rather than looked up again, so the only way to
 * hold a slot is to be holding the function that frees it, and a caller that
 * puts that call in a `finally` cannot leak one.
 */
export function openA2aGrantStream(
  grantId: string,
): { ok: true; release: () => void } | { ok: false; detail: string } {
  const current = openStreams.get(grantId) ?? 0;
  if (current >= A2A_GRANT_BUDGET.concurrentStreams) {
    return { ok: false, detail: `${current} open streams, limit ${A2A_GRANT_BUDGET.concurrentStreams}` };
  }
  openStreams.set(grantId, current + 1);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = (openStreams.get(grantId) ?? 1) - 1;
      if (remaining > 0) {
        openStreams.set(grantId, remaining);
      } else {
        openStreams.delete(grantId);
      }
    },
  };
}

/** How many streams this grant is holding. For a test and for a log line. */
export function countA2aGrantStreams(grantId: string): number {
  return openStreams.get(grantId) ?? 0;
}

/**
 * Take a file-transfer slot on the CONNECTION, or refuse.
 *
 * BOTH SIDES TAKE ONE, and that is deliberate rather than accidental symmetry.
 * The serving route takes it beside its per-share cap, which is what closes the
 * "N shares, 2N transfers" gap; the downloader takes it before it calls, so this
 * instance cannot open more transfers against one peer than it would serve that
 * peer. The counter is per process, like the stream one and for the same reason:
 * it bounds THIS process's descriptors and buffers, and a durable count would
 * outlive the sockets it stood for and refuse a peer after a crash.
 *
 * The release is handed back rather than looked up, so a caller holding it in a
 * `finally` cannot leak a slot.
 */
export function openA2aGrantFileTransfer(
  grantId: string,
): { ok: true; release: () => void } | { ok: false; detail: string } {
  const current = openFileTransfers.get(grantId) ?? 0;
  if (current >= A2A_GRANT_BUDGET.concurrentFileTransfers) {
    return {
      ok: false,
      detail: `${current} file transfers, limit ${A2A_GRANT_BUDGET.concurrentFileTransfers}`,
    };
  }
  openFileTransfers.set(grantId, current + 1);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = (openFileTransfers.get(grantId) ?? 1) - 1;
      if (remaining > 0) {
        openFileTransfers.set(grantId, remaining);
      } else {
        openFileTransfers.delete(grantId);
      }
    },
  };
}

/** How many transfers this grant is holding. For a test and for a log line. */
export function countA2aGrantFileTransfers(grantId: string): number {
  return openFileTransfers.get(grantId) ?? 0;
}

/** For a test that wants the next case to start from an empty budget. */
export function resetA2aGrantBudgetForTests(): void {
  conversationWindow.clear();
  turnWindow.clear();
  openStreams.clear();
  openFileTransfers.clear();
}
