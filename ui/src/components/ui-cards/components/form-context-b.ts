import { createContext, useContext, useEffect, useRef } from "react";

/*
 * FormFlow and the fields inside it talk through this context, never through
 * a data model: a field registers how to read its value (and, for a vault
 * field, how to flush its staged capture), and FormFlow asks on submit.
 */

export type FormField = {
  /** The value FormFlow puts under the field's id in the submit context. Absent for a vault field. */
  getValue?: () => unknown;
  /** Runs before the submit action is emitted (a vault field hands its secret to `captureSecret` here). */
  flush?: () => void;
};

export type FormFlowApi = {
  /** True while the form is answered or read-only: every field disables itself. */
  locked: boolean;
  register: (id: string, field: FormField) => () => void;
};

export const FormFlowContext = createContext<FormFlowApi | null>(null);

/** Register a field with the nearest FormFlow; outside one this is a no-op and `locked` is false. */
export function useFormField(id: string, field: FormField): { inForm: boolean; locked: boolean } {
  const api = useContext(FormFlowContext);
  const latest = useRef(field);
  latest.current = field;
  useEffect(() => {
    if (!api) return;
    return api.register(id, {
      getValue: () => latest.current.getValue?.(),
      flush: () => latest.current.flush?.(),
    });
  }, [api, id]);
  return { inForm: Boolean(api), locked: Boolean(api?.locked) };
}
