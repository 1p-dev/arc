import { type PersonActivityListener, registerPersonActivityListenerFor } from "../infra/person-activity.js";

/** Registers a test's person activity listener, as an operator extension would, and returns its unregister handle. */
export function listenToPersonActivity(listener: PersonActivityListener): () => void {
  const registered = registerPersonActivityListenerFor("test", listener);
  if (!registered.ok) {
    throw new Error(registered.message);
  }
  return registered.unregister;
}
