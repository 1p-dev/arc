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
 * Whether the chat draws nothing for this entry, whatever else is true of the
 * chat. An entry with no card of its own also draws nothing, but that is the
 * card's dispatch and not a fact to read here.
 */
export function isHiddenFromOperator(system: EntryFacts | undefined): boolean {
  if (!system) return false;
  return (
    isSurfacePresenceNotice(system) ||
    isDuplicateVoiceInterruption(system) ||
    // The wake that starts a turn for a member the agent shared with.
    system.type === "share-wake"
  );
}
