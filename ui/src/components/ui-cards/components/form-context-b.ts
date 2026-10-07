import { createContext, useContext, useEffect, useRef } from "react";

/*
 * FormFlow and the fields inside it talk through this context, never through
 * a data model: a field registers how to read its value and, for a vault
 * field, how to flush its staged capture; it pushes whether it is blocking the
 * submit (required and empty, or a failing check) after each of its own
 * renders, so FormFlow's button is never one commit behind; and it says when
 * its value changed, for `autoSubmit`.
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
};

export type FormFlowApi = {
  /** True while the form is answered or read-only: every field disables itself. */
  locked: boolean;
  register: (id: string, field: FormField) => () => void;
  /** The field's blocking state after its render; FormFlow re-renders when it changes. */
  setBlocking: (id: string, blocking: boolean) => void;
  /** A field's value changed by the user's hand: with `autoSubmit`, FormFlow may submit. */
  changed: (id: string) => void;
};

export const FormFlowContext = createContext<FormFlowApi | null>(null);

/** Register a field with the nearest FormFlow; outside one this is a no-op and `locked` is false. */
export function useFormField(id: string, field: FormField): { inForm: boolean; locked: boolean; changed: () => void } {
  const api = useContext(FormFlowContext);
  const latest = useRef(field);
  latest.current = field;
  const blocking = Boolean(field.blocking?.());
  useEffect(() => {
    if (!api) return;
    return api.register(id, {
      getValue: () => latest.current.getValue?.(),
      flush: () => latest.current.flush?.(),
      blocking: () => Boolean(latest.current.blocking?.()),
      instant: field.instant,
    });
    // `instant` is a static property of the field kind.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, id]);
  useEffect(() => {
    api?.setBlocking(id, blocking);
  }, [api, id, blocking]);
  return { inForm: Boolean(api), locked: Boolean(api?.locked), changed: () => api?.changed(id) };
}
