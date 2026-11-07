/**
 * A card's edits as the person makes them (private-repo task card-edits-reach-the-agent). Two readings of one
 * thing, the card's input fields (the canon's `readEditableFieldPaths`, as the runtime reads them):
 *
 * - whether any field now holds something other than what the card drew (`sameFieldValue`, so typing and undoing is
 *   no change), which a button's `changedLabel` reads ("Review changes" in place of "Suggest changes");
 * - the save: about two seconds after the person stops changing them, every field's value goes to the card's server
 *   copy through the host's `save` (`ui.cards.saveValues`), so the agent can read them. Only while the card can be
 *   answered from this chat: the host passes no `save` otherwise.
 *
 * A save that fails loses nothing of the person's: what they typed is in the surface and its draft (host/draft.ts)
 * and goes with their answer; meanwhile the card says so quietly. A save that could not reach the runtime is tried
 * again ten seconds later; one it refused is tried again with the person's next change. A card that moved on (answered
 * elsewhere, or changed by the agent) is not tried again; a new revision starts its own saves. A save still waiting
 * when the card is put away (a remount, a tab closed in the app) is sent at once, unless the card has moved on.
 */
import { createContext, useEffect, useRef, useState } from "react";
import { readEditableFieldPaths, resolveBindingPath, sameFieldValue } from "./canon";
import type { CardRecord } from "./cardRecord";
import type { Engine } from "./engine";

/**
 * Saves the card's field values for its agent: saved; refused because the card moved on (answered, changed, gone);
 * refused for what was typed, which waiting will not fix; or failed on the way, which it may.
 */
export type SaveValues = (values: Record<string, unknown>) => Promise<"saved" | "moved" | "refused" | "failed">;

/** Whether the person has changed any of the card's fields from what it drew; false outside a surface. */
export const CardChangedContext = createContext(false);

/** How long after the last change the fields are saved. */
export const SAVE_DELAY_MS = 2000;
/** How long after a failed save it is tried again, when nothing else changes first. */
export const RETRY_DELAY_MS = 10_000;

export function useCardEdits(engine: Engine, card: CardRecord, save: SaveValues | undefined): { changed: boolean; unsaved: boolean } {
  const [changed, setChanged] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const saveRef = useRef(save);
  saveRef.current = save;
  const cardRef = useRef(card);
  cardRef.current = card;
  const { uiId, round, revision } = card;
  useEffect(() => {
    const surface = engine.surface(uiId);
    const paths = readEditableFieldPaths(cardRef.current.spec?.components);
    if (!surface || paths.length === 0) return;
    const data = cardRef.current.data;
    // A field cleared to nothing goes as null, so the save says it is empty rather than leaving it out.
    const read = () => Object.fromEntries(paths.map((path) => [path.slice(1), surface.dataModel.get(path) ?? null]));
    const differs = () => paths.some((path) => !sameFieldValue(surface.dataModel.get(path), resolveBindingPath(path, data, "")));
    // What the server holds: the drawn values until a save lands, so a draft brought back by a reload is saved too.
    let sent = JSON.stringify(Object.fromEntries(paths.map((path) => [path.slice(1), resolveBindingPath(path, data, "") ?? null])));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const flush = async () => {
      timer = undefined;
      const values = read();
      const json = JSON.stringify(values);
      if (json === sent || !saveRef.current) return;
      const outcome = await saveRef.current(values);
      if (outcome !== "failed") sent = json;
      if (!alive) return;
      setUnsaved(outcome === "failed" || outcome === "refused");
      if (outcome === "failed") timer = setTimeout(() => void flush(), RETRY_DELAY_MS);
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), SAVE_DELAY_MS);
    };
    const onChange = () => {
      setChanged(differs());
      schedule();
    };
    setChanged(differs());
    if (differs()) schedule();
    const subscriptions = paths.map((path) => surface.dataModel.subscribe(path, onChange));
    return () => {
      alive = false;
      for (const subscription of subscriptions) subscription.unsubscribe();
      clearTimeout(timer);
      // Put away with a save waiting: sent now, unless the card has moved to another round or revision meanwhile.
      const now = cardRef.current;
      if (timer !== undefined && now.uiId === uiId && now.round === round && now.revision === revision) void flush();
    };
  }, [engine, uiId, round, revision]);
  return { changed, unsaved };
}
