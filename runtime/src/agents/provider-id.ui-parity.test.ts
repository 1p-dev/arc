// Which provider ids share their accounts is decided in provider-id.ts. The UI's copy (ui/src/lib/providerAuthId.ts)
// tells the question before a yes whether a provider has more than one account. The UI module is loaded by a computed
// path so the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { normalizeProviderIdForAuth } from "./provider-id.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "providerAuthId.ts");

it("the web app groups provider ids as the runtime does", async () => {
  const { providerAuthId } = (await import(uiModule)) as { providerAuthId: (provider: string) => string };
  const ids = (
    "z.ai z-ai zai opencode-zen opencode opencode-go-auth opencode-go kimi kimi-code kimi-coding " +
    "bedrock aws-bedrock amazon-bedrock bytedance doubao volcengine volcengine-plan byteplus byteplus-plan " +
    "anthropic my-router xiaomi-token-plan Volcengine-Plan constructor"
  )
    .split(" ")
    .concat(" volcengine-plan ");
  expect(ids.map(providerAuthId)).toEqual(ids.map(normalizeProviderIdForAuth));
});
