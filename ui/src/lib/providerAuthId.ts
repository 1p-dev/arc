/**
 * The provider id whose accounts serve a provider: a coding plan shares its vendor's, and older spellings are one with
 * the current id. The runtime's rule is `normalizeProviderIdForAuth` (runtime/src/agents/provider-id.ts); the UI cannot
 * import it, so runtime/src/agents/provider-id.ui-parity.test.ts pins this copy to it (this file must import nothing).
 */
const SAME_ACCOUNTS: Readonly<Record<string, string>> = {
  "z.ai": "zai",
  "z-ai": "zai",
  "opencode-zen": "opencode",
  "opencode-go-auth": "opencode-go",
  "kimi-code": "kimi",
  "kimi-coding": "kimi",
  bedrock: "amazon-bedrock",
  "aws-bedrock": "amazon-bedrock",
  bytedance: "volcengine",
  doubao: "volcengine",
  "volcengine-plan": "volcengine",
  "byteplus-plan": "byteplus",
};

export function providerAuthId(provider: string): string {
  const id = provider.trim().toLowerCase();
  return Object.hasOwn(SAME_ACCOUNTS, id) ? SAME_ACCOUNTS[id] : id;
}
