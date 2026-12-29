// Typed system entries the chat never draws for the operator, in one place. The
// notice card returns nothing for them, and the converter reads the same answer
// to know such an entry does not stand between two notices. The entries stay in
// the transcript and the agent still reads them: only the drawing goes.

/** The few facts about a typed system entry these checks read. */
type EntryFacts = { readonly type: string; readonly data?: Record<string, unknown> };

/**
 * A surface-presence announcement -- "Surface attached: sidekick-desktop (native
 * chat window on ...)", and its detach twin -- written by the runtime's
 * surface-presence registry (runtime/src/sessions/surface-presence.ts) for
 * every surface it tracks: webchat, the Site Assist panel, the Sidekick window
 * and extension, any channel.
 *
 * The operator never sees these (ruling, 2026-09-11): which window a chat is
 * open in is not news to the person sitting in front of it. The agent does need
 * to know which surface it is talking through, so the entry still reaches the
 * model through the wire adapter.
 */
function isSurfacePresenceNotice(system: EntryFacts): boolean {
  return system.type === "system-notice" && system.data?.source === "surface";
}

/**
 * Voice interruptions already render beside the caller's next message from the
 * authoritative [[e:voice-interrupt]] marker, so the system entry is a
 * duplicate. The runtime's model-context adapter omits that same duplicate.
 */
function isDuplicateVoiceInterruption(system: EntryFacts): boolean {
  return system.data?.source === "voice" && system.data?.event === "interrupted";
}

/**
 * The typed input of the turn that continues a reply a dropped call cut off
 * (runtime voice/voice-resume.ts). The operator sees the reconnect notice
 * beside it; this one is the agent's instruction, not news for them.
 */
function isVoiceResumeTurn(system: EntryFacts): boolean {
  return system.type === "system-notice" && system.data?.source === "voice" && system.data?.event === "resume";
}

/**
 * Whether a `timer-callback` entry was set by the agent itself (or predates
 * `data.setBy`, which reads defensively as `"agent"`). Only a timer explicitly
 * marked `setBy: "person"` draws its own notice strip in the thread; an agent's
 * own timer draws no card and joins the collapsed silent-turn detail instead.
 */
export function isAgentTimerCallback(system: EntryFacts | undefined): boolean {
  return system?.type === "timer-callback" && system.data?.setBy !== "person";
}

/** Short label for an agent timer reminder (`data.uiMessage`), else `"Scheduled callback"`. Never reads model text. */
export function agentTimerLabel(system: EntryFacts | undefined): string {
  const uiMessage = system?.data?.uiMessage;
  return typeof uiMessage === "string" && uiMessage.trim() ? uiMessage.trim() : "Scheduled callback";
}

export const VISIBLE_VOICE_NOTICE_EVENTS: ReadonlySet<string> = new Set([
  "error",
  "no-response",
  "reconnected",
  // Kept for historical transcripts; current call start/end entries use
  // type:"mode-change" and their dedicated mode card.
  "call-started",
  "call-ended",
]);

/**
 * Whether a catch-all `system-notice` entry has an explicit strip in the chat.
 * Any other `system-notice` (such as `memory-reminder` or an unknown source)
 * renders nothing in `SystemNoticeCard`, so `drawsNothingForOperator` treats it
 * the same way and never splits silent turns or notices across it.
 */
export function isVisibleSystemNotice(system: EntryFacts | undefined): boolean {
  if (!system || system.type !== "system-notice") return false;
  const source = typeof system.data?.source === "string" ? system.data.source : undefined;
  const event = typeof system.data?.event === "string" ? system.data.event : undefined;
  if (
    source === "project-assignment" ||
    // The agent's type changed since this chat last ran (runtime agents/prompt/agent-type-line.ts).
    source === "agent-type" ||
    // A new chat told that its coding harness runs unfenced on Arc's own computer.
    source === "harness-start" ||
    source === "tool-result-unmask" ||
    source === "harness-nudge" ||
    source === "pre-compaction-check" ||
    // A restart cut short the turn that was handling the operator's message, and a question still waits.
    source === "operator-question-open" ||
    // A card refused an answer that had waited in the chat's queue: it had been changed, closed or answered.
    source === "card-answer" ||
    // An older child chat told it keeps, or moved off, the pool it inherited; a new chat told which sign-in it took.
    source === "account-pools"
  ) {
    return true;
  }
  if (source === "voice") {
    return event !== undefined && VISIBLE_VOICE_NOTICE_EVENTS.has(event);
  }
  return false;
}

/**
 * Whether the card is told to draw nothing for this entry: the deliberate
 * hides. The card reads this one; the converter reads it through
 * {@link drawsNothingForOperator}.
 */
export function isHiddenFromOperator(system: EntryFacts | undefined): boolean {
  if (!system) return false;
  return (
    isSurfacePresenceNotice(system) ||
    isDuplicateVoiceInterruption(system) ||
    isVoiceResumeTurn(system) ||
    isAgentTimerCallback(system) ||
    // The wake that starts a turn for a member the agent shared with.
    system.type === "share-wake"
  );
}

/**
 * Entry types the card dispatch (`SystemNoticeCard`) has no branch for at all,
 * so it falls through to nothing whatever the entry carries. The runtime writes
 * them for the agent: a Sidekick computer's access changing, a worker's stop
 * order, a journal wait waking, a runner result, the files a run was given. A
 * type whose card can still return nothing on bad data (`a2a-transfer`,
 * `a2a-delivery-failed`), one the chat draws from another component
 * (`engram-session-context`) and the catch-all `system-notice` (checked via
 * {@link isVisibleSystemNotice}) are not here.
 *
 * Why a list, and not the card's own answer: the converter would have to import
 * the dispatch, and with it a 2,000-line module and everything it renders, into
 * a library the chat's sync code loads. The list is pinned the dangerous way
 * round, by a test that renders the card for every entry in it
 * (system-notice-visibility.test.tsx): an entry here that later gets a card
 * fails that test. A type missing from it only means two notices around it are
 * both drawn, which is how they were drawn before.
 */
export const ENTRY_TYPES_WITH_NO_CARD: ReadonlySet<string> = new Set([
  "acp-progress",
  "arc-moved",
  // An agent-started backup or import ended: the agent's reply is the report.
  "backup-job",
  "cli-watchdog",
  "compaction-warning",
  "connection-setup",
  "exec-event",
  "fold-unindexed",
  "harness-work-lost",
  "inbound-media",
  "manager-stop",
  // A Memory Space's copy ended or was cut off: the agent's reply is the report.
  "memory-copy",
  "notification-event",
  "open-wait",
  // A watched place's arrival or departure: the agent's reply is the report.
  "place-event",
  "position-taken-over",
  "post-compaction-check",
  "pre-compaction-check",
  "prepared-agent-attachment",
  "prepared-agent-result",
  "prepared-agent-task",
  "run-result",
  "session-end",
  "sidekick-mode-changed",
  "storage-cleanup-requested",
  "team-chat-guidance",
  "team-chat-undelivered",
  "tool-call-recovery",
  "user-prompt-answer-unverified",
  "voice-request",
  "wait-ended",
  "worker-cancelled",
  "worker-overload",
  "worker-resumed",
]);

/**
 * Whether the chat draws nothing for this entry, so that it does not stand
 * between two notices or split silent turns. The deliberate hides, the types
 * with no card, and catch-all `system-notice` entries without an explicit strip.
 */
export function drawsNothingForOperator(system: EntryFacts | undefined): boolean {
  if (!system) return false;
  if (system.type === "system-notice" && !isVisibleSystemNotice(system)) return true;
  return isHiddenFromOperator(system) || ENTRY_TYPES_WITH_NO_CARD.has(system.type);
}
