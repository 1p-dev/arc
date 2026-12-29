/**
 * Coordinates explicit operator project/All choices against explicit chat
 * presses (from the app rail or the chat list) so whichever the operator
 * pressed last decides the project scope, and every press on a chat — even one
 * already open — can bring a single-project list back to that chat's project.
 */

export interface ChatProjectAdoptionPress {
  sessionKey: string;
  seq: number;
  at: number;
}

export interface ChatProjectAdoptionState {
  projectChoiceSeq: number;
  chatPress: ChatProjectAdoptionPress | null;
  pendingCount: number;
  lastChatPressAt: number;
}

let seq = 0;
let projectChoiceSeq = 0;
let adoptingDepth = 0;
let pendingCount = 0;
let lastChatPressAt = 0;
let chatPress: ChatProjectAdoptionPress | null = null;
let snapshot: ChatProjectAdoptionState = {
  projectChoiceSeq,
  chatPress,
  pendingCount,
  lastChatPressAt,
};

const listeners = new Set<() => void>();

function refreshSnapshot(): void {
  snapshot = { projectChoiceSeq, chatPress, pendingCount, lastChatPressAt };
}

function emitPress(): void {
  refreshSnapshot();
  for (const listener of listeners) listener();
}

/**
 * Runs `fn` while marking any resulting project-setter calls as automatic chat
 * adoption rather than an explicit operator project choice.
 */
export function runChatProjectAdoption(fn: () => void): void {
  adoptingDepth += 1;
  try {
    fn();
  } finally {
    adoptingDepth -= 1;
  }
}

/**
 * Records an explicit operator choice of a project or All projects. Any chat
 * press or in-flight adoption started earlier will not overrule this choice.
 */
export function noteExplicitProjectChoice(): void {
  if (adoptingDepth > 0) return;
  seq += 1;
  projectChoiceSeq = seq;
  refreshSnapshot();
}

/**
 * Records an explicit operator press on a chat entry (on the app rail or in the
 * sidebar chat list) so even an already-open chat re-adopts its project when
 * the list is showing a single project.
 */
export function requestChatProjectAdoption(sessionKey: string): void {
  const trimmed = sessionKey.trim();
  if (!trimmed) return;
  seq += 1;
  const now = Date.now();
  lastChatPressAt = now;
  chatPress = { sessionKey: trimmed.toLowerCase(), seq, at: now };
  emitPress();
}

/** Clears a handled chat press if no newer press has superseded it. */
export function clearChatProjectAdoptionPress(handledSeq: number): void {
  if (!chatPress || chatPress.seq !== handledSeq) return;
  chatPress = null;
  refreshSnapshot();
}

/** Marks an asynchronous chat-project adoption read as started or finished. */
export function beginChatProjectAdoptionRead(): () => void {
  pendingCount += 1;
  refreshSnapshot();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    pendingCount = Math.max(0, pendingCount - 1);
    refreshSnapshot();
  };
}

export function getChatProjectAdoptionState(): ChatProjectAdoptionState {
  return snapshot;
}

export function getChatProjectAdoptionPress(): ChatProjectAdoptionPress | null {
  return chatPress;
}

export function subscribeChatProjectAdoption(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetChatProjectAdoptionForTests(): void {
  seq = 0;
  projectChoiceSeq = 0;
  adoptingDepth = 0;
  pendingCount = 0;
  lastChatPressAt = 0;
  chatPress = null;
  emitPress();
}
