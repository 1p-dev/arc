export const FORGE_BOOTSTRAP_MARKER = "<!-- aa:forge-bootstrap -->";

export function buildForgeBootstrapMessage(text = "I'd like to create an agent."): string {
  return `${text}\n${FORGE_BOOTSTRAP_MARKER}`;
}

export function isForgeBootstrapMessage(text: string): boolean {
  return text.includes(FORGE_BOOTSTRAP_MARKER);
}
