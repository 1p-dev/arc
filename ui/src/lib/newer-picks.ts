/**
 * What a person picked for a new chat after its first message had left with their earlier picks. The chat exists by the
 * time this is asked, so a changed pick is written to it, and a pick that was taken back is written as `null`: the
 * message carried it, so leaving it out would keep it.
 */

type Picks = Record<string, unknown>;

/** The picks only a chat's start takes. */
export type StartOnlyPick = "runOn" | "autoModel";

export interface NewerPicks {
  /** The settings to write to the chat, in `sessions.patch`'s own fields. */
  patch: Record<string, unknown>;
  /** A pick that changed too late to have any effect in this chat. */
  startOnly: StartOnlyPick | null;
}

export function newerPicks(sent: Picks, now: Picks): NewerPicks {
  const patch: Record<string, unknown> = {};
  const autoOn = now.autoModel === true && sent.autoModel !== true;
  const autoOff = now.autoModel !== true && sent.autoModel === true;
  // Auto picked too late changes nothing here: the chat keeps the model and effort it was started with.
  if (!autoOn) {
    // Auto writes the model and effort it chose to the chat, so taking Auto off has to take those off too.
    const model = autoOff || now.model !== sent.model;
    if (model) patch.model = now.model ?? null;
    // A model written alone takes the chat's effort off, so an effort that is still picked goes with it.
    if (autoOff || now.thinkingLevel !== sent.thinkingLevel || (model && now.thinkingLevel !== undefined)) {
      patch.thinkingLevel = now.thinkingLevel ?? null;
    }
  }
  // Auto picked too late leaves Fast as the chat was started with it, too.
  if (!autoOn && now.fastMode !== sent.fastMode) {
    patch.fastMode = now.fastMode ?? null;
    // The server counts "on" only with word that its cost was shown.
    if (now.fastMode === true && now.fastModeCostShown === true) patch.fastModeCostShown = true;
  }
  if (now.poolId !== sent.poolId || now.poolCoversChildren !== sent.poolCoversChildren) {
    patch.poolId = now.poolId ?? null;
    if (now.poolId !== undefined && now.poolCoversChildren !== undefined) {
      patch.poolCoversChildren = now.poolCoversChildren;
    }
  }
  const startOnly = (now.runOn ?? null) !== (sent.runOn ?? null) ? "runOn" : autoOn ? "autoModel" : null;
  return { patch, startOnly };
}

/**
 * The same two sides once the server has said which picks it stored (`applied`; a server that doesn't say stored them
 * all). A pick it left out was not carried, so it is written again. The exceptions are a model and Auto: the chat already
 * says why it is not on that model, and Auto can't be written, so they are dropped unless the person picked anew. Fast
 * turned on is dropped too, with the message or after it had left: its cost was shown for the refused model.
 */
export function settledPicks(sent: Picks, now: Picks, applied?: readonly string[]): { carried: Picks; wanted: Picks } {
  const carried = { ...sent };
  const wanted = { ...now };
  for (const name of applied ? Object.keys(sent) : []) {
    if (sent[name] === undefined || applied.includes(name)) continue;
    delete carried[name];
    const goesWithModel =
      name === "model" || name === "autoModel" || (sent.fastMode === true && (name === "fastMode" || name === "fastModeCostShown"));
    if (goesWithModel && now[name] === sent[name]) delete wanted[name];
  }
  const modelRefused = applied !== undefined && Boolean(sent.model) && !applied.includes("model");
  if (modelRefused && now.model === sent.model && now.fastMode === true && sent.fastMode !== true) {
    delete wanted.fastModeCostShown;
    if (carried.fastMode === undefined) delete wanted.fastMode;
    else wanted.fastMode = carried.fastMode;
  }
  return { carried, wanted };
}

/** The picks an accepted send says were stored; undefined when the server said nothing about them. */
export function appliedPicksOf(outcome: unknown): readonly string[] | undefined {
  return outcome && typeof outcome === "object"
    ? (outcome as { appliedOverrides?: readonly string[] }).appliedOverrides
    : undefined;
}

export function hasNewerPicks(sent: Picks, now: Picks): boolean {
  const { patch, startOnly } = newerPicks(sent, now);
  return startOnly !== null || Object.keys(patch).length > 0;
}

export function startOnlyPickMessage(pick: StartOnlyPick): string {
  const name = pick === "runOn" ? "Run on" : "Auto";
  return `${name} can't change once a chat has started. Your message wasn't sent. Send it again to go on here, or start a new chat.`;
}
