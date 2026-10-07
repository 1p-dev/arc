/**
 * Which `clientMessageId`s were card presses this runtime accepted. A tiny
 * registry with no imports, so the model-context pass in the embedded runner
 * (`pi-embedded-runner/google.ts`) can ask without loading the gateway
 * modules the cards runtime is wired to. The install sets it; before the
 * install, no key is a press, which is the safe answer.
 */

let lookup: ((clientMessageId: string) => boolean) | null = null;

export function setAcceptedPressKeyLookup(next: ((clientMessageId: string) => boolean) | null): void {
  lookup = next;
}

export function isAcceptedPressKey(clientMessageId: string): boolean {
  if (!lookup) {
    return false;
  }
  try {
    return lookup(clientMessageId);
  } catch {
    return false;
  }
}
