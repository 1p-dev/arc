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
  register: (id: string, field: FormField) => () => void;
  /** A field's value changed by the user's hand: with `autoSubmit`, FormFlow may submit. */
  changed: (id: string) => void;
};

export const FormFlowContext = createContext<FormFlowApi | null>(null);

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
 * `locked` is false. Put `ref` on the field's root element.
 */
export function useFormField(
  id: string,
  field: Pick<FormField, "getValue" | "flush" | "blocking" | "instant">,
): { inForm: boolean; locked: boolean; changed: () => void; ref: (element: HTMLElement | null) => void } {
  const api = useContext(FormFlowContext);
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
  return { inForm: Boolean(api), locked: Boolean(api?.locked), changed: () => api?.changed(id), ref };
}
