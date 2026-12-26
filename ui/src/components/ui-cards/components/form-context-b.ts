import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";

/*
 * FormFlow and the fields inside it talk through this context, never through
 * a data model: a field registers how to read its value, whether it holds the
 * submit back (required and empty, or a check failing), for a vault field how
 * to flush its staged capture, and how to bring it into view; and it says
 * when its value changed, for `autoSubmit`.
 *
 * Every field of a form is registered, wherever it sits: FormFlow keeps all
 * its steps mounted, Tabs all its panels and Disclosure its body, each hidden
 * while out of view. A panel that can be out of view wraps its content in a
 * `RevealScope`, so a field knows the chain of panels between it and the
 * form, and a submit held back by a field on another step, in another tab or
 * in a closed disclosure brings that field forward and focuses it.
 *
 * The field the form last held a submit or a step on is named in
 * `FormHeldContext`; while it still holds, `useFormField` returns `held`, and
 * the field says so under itself ("Required", or its own failing check).
 * Once the form is answered (`answered`), every field reads its answer back
 * as plain text instead of drawing a locked control.
 */

export type FormField = {
  /** The value FormFlow puts under the field's id in the submit context. Absent for a vault field. */
  getValue?: () => unknown;
  /** Runs before the submit action is emitted (a vault field hands its secret to `captureSecret` here). */
  flush?: () => void;
  /** True while the field holds the submit back: required and empty, or a check failing. */
  blocking?: () => boolean;
  /** A single-click field (a confirm, one choice): the one `autoSubmit` may submit on. */
  instant?: boolean;
  /** Brings the field's panels forward, outermost first: its step, its tab, its disclosure. */
  reveal?: () => void;
  /** The field's root element once drawn: the document order of the fields, and where focus goes. */
  element?: () => HTMLElement | null;
};

export type FormFlowApi = {
  /** True while the form is answered or read-only: every field disables itself. */
  locked: boolean;
  /** True once the form is answered: a field reads its answer back as plain text, not a locked control. */
  answered?: boolean;
  register: (id: string, field: FormField) => () => void;
  /** A field's value changed by the user's hand: with `autoSubmit`, FormFlow may submit. */
  changed: (id: string) => void;
};

export const FormFlowContext = createContext<FormFlowApi | null>(null);

/** The id of the field the form last held a submit or a step on, until the form moves on. */
export const FormHeldContext = createContext<string | null>(null);

/**
 * The vault fields an answered card's answer carried, by the `<name>` of their `/__vault/<name>` binding, from the
 * chat's row about the answer (the host's, chat/transcript.ts): an answered VaultField that this page did not see
 * captured reads "Saved to vault" by it. Null where the host does not know.
 */
export const AnsweredSecretsContext = createContext<readonly string[] | null>(null);

/**
 * True when the card's chat takes no secret at all (operator ruling, 2026-10-20: a hosted A2A chat, or a jailed
 * agent's chat strangers reach), as `ui.cards.get` says on the record (`secretsRefused`). A VaultField there takes no
 * value and says why; the runtime issues it no capture ticket and refuses a press that carries one.
 */
export const SecretsRefusedContext = createContext(false);

/**
 * The vault fields, by the `<name>` of their binding, whose secret went with an answer that was refused: the secret is
 * gone, so the form holds its submit until each is filled again, also where the card calls the field optional. Without
 * that the next press would send the answer without the secret, and the person would think it went along. `at` is the
 * card's round and revision: a hold belongs to the card it was refused on, and ends when the card changes.
 */
export const VaultAgainContext = createContext<{ at: string; names: readonly string[] }>({ at: "", names: [] });

/**
 * Where a form is, kept for its card while the card is open (the host's draft, host/draft.ts), so a remount or a
 * reload brings a half-filled form back to the same step. The typed values are kept by the host from the data
 * model; a form keeps its step here, by its component id, and clears the draft on its own submit and skip.
 * Absent outside a live, open card (a gallery, a test, an answered card): the form then starts on its first step.
 */
export type FormDraftApi = {
  step: (formId: string) => number | undefined;
  saveStep: (formId: string, step: number) => void;
  clear: () => void;
};

export const FormDraftContext = createContext<FormDraftApi | null>(null);

/** The panels between a field and its form, outermost first; each brings its own panel forward. */
const RevealContext = createContext<readonly (() => void)[]>([]);

/** A panel that can be out of view (a form step, a tab, a closed disclosure); `reveal` brings it forward. */
export function RevealScope({ reveal, children }: { reveal: () => void; children?: ReactNode }) {
  const parent = useContext(RevealContext);
  const latest = useRef(reveal);
  useEffect(() => {
    latest.current = reveal;
  });
  const chain = useMemo(() => [...parent, () => latest.current()], [parent]);
  return createElement(RevealContext.Provider, { value: chain }, children);
}

/**
 * Register a field with the nearest FormFlow; outside one this is a no-op and
 * `locked`, `answered` and `held` are false. Put `ref` on the field's root
 * element, and hand `held` (why it holds) and, once `answered`, its answer to
 * the field's chrome (FieldShell).
 */
export function useFormField(
  id: string,
  field: Pick<FormField, "getValue" | "flush" | "blocking" | "instant">,
): { inForm: boolean; locked: boolean; answered: boolean; held: boolean; changed: () => void; ref: (element: HTMLElement | null) => void } {
  const api = useContext(FormFlowContext);
  const heldId = useContext(FormHeldContext);
  const chain = useContext(RevealContext);
  const latest = useRef(field);
  latest.current = field;
  const panels = useRef(chain);
  panels.current = chain;
  const element = useRef<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    element.current = node;
  }, []);
  useEffect(() => {
    if (!api) return;
    return api.register(id, {
      getValue: () => latest.current.getValue?.(),
      flush: () => latest.current.flush?.(),
      blocking: () => Boolean(latest.current.blocking?.()),
      instant: field.instant,
      reveal: () => {
        for (const bring of panels.current) bring();
      },
      element: () => element.current,
    });
    // `instant` is a static property of the field kind.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, id]);
  // Held: the form stopped on this field and it still holds, read from this render's value, so filling it clears it.
  const held = Boolean(api) && heldId === id && Boolean(field.blocking?.());
  return { inForm: Boolean(api), locked: Boolean(api?.locked), answered: Boolean(api?.answered), held, changed: () => api?.changed(id), ref };
}
