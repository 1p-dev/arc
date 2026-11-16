/**
 * The composer asks the model picker to open: a send was refused because the
 * chat has no model to run on (every connected account is kept out of automatic
 * use, routable model lists plan) and the person has to pick one, which pins it
 * for this chat. A window event, since the composer and the picker share no
 * parent that holds the picker's open state.
 */
export const SELECT_MODEL_EVENT = "player-one:select-model";

export function requestModelSelection(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SELECT_MODEL_EVENT));
  }
}
