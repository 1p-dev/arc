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
    // The wake that starts a turn for a member the agent shared with.
    system.type === "share-wake"
  );
}

/**
 * Entry types the card dispatch (`SystemNoticeCard`) has no branch for at all,
 * so it falls through to nothing whatever the entry carries. The runtime writes
 * them for the agent: a Sidekick computer's access changing, a worker's stop
 * order, the files a run was given. A type whose card
 * can still return nothing on bad data (`a2a-transfer`, `a2a-delivery-failed`),
 * one the chat draws from another component (`engram-session-context`) and the
 * catch-all `system-notice` are not here.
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
  // An agent-started backup or import ended: the agent's reply is the report.
  "backup-job",
  "cli-watchdog",
  "compaction-warning",
  "connection-setup",
  "exec-event",
  "fold-unindexed",
  "inbound-media",
  "manager-stop",
  // A Memory Space's copy ended or was cut off: the agent's reply is the report.
  "memory-copy",
  "notification-event",
  // A watched place's arrival or departure: the agent's reply is the report.
  "place-event",
  "pre-compaction-check",
  "prepared-agent-attachment",
  "prepared-agent-result",
  "prepared-agent-task",
  "sidekick-mode-changed",
  "storage-cleanup-requested",
  "team-chat-guidance",
  "tool-call-recovery",
  "user-prompt-answer-unverified",
  "worker-cancelled",
  "worker-resumed",
]);

/**
 * Whether the chat draws nothing for this entry, so that it does not stand
 * between two notices. The deliberate hides, and the types with no card.
 */
export function drawsNothingForOperator(system: EntryFacts | undefined): boolean {
  if (!system) return false;
  return isHiddenFromOperator(system) || ENTRY_TYPES_WITH_NO_CARD.has(system.type);
}
