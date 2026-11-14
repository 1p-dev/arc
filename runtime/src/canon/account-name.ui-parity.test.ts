// The account display-name rule has two implementations in packages with no
// import path between them: the canon owner here (account-name.ts), read by the
// agents' tools, and the UI copy in ui/src/lib/accountName.ts, read by every
// surface that names an account (the Accounts rows and the account window, the
// header's chips). If they disagreed, an agent could tell the operator about
// "Work" while the page showed an email. This pin runs both over the same
// corpus. The UI module is loaded by a computed path so the runtime's
// type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { type AccountDisplayNameInput, accountDisplayName } from "./account-name.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "accountName.ts");

type UiModule = { accountDisplayName: (input: AccountDisplayNameInput) => string };

let ui: UiModule;

const CORPUS: AccountDisplayNameInput[] = [
  { accountName: "Work", email: "ada@example.com", providerName: "xAI" },
  { accountName: "Work", providerName: "Claude" },
  { accountName: " Work ", email: "ada@example.com", providerName: "Claude" },
  { email: "ada@example.com", providerName: "xAI" },
  { accountName: "", email: "ada@example.com", providerName: "xAI" },
  { accountName: "   ", email: "ada@example.com", providerName: "xAI" },
  { accountName: null, email: null, providerName: "OpenAI" },
  { accountName: "", email: "  ", providerName: "ElevenLabs" },
  { providerName: "xAI" },
];

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

describe("the account display name, UI against canon", () => {
  it("answers every case the same", () => {
    for (const input of CORPUS) {
      expect(ui.accountDisplayName(input), JSON.stringify(input)).toBe(accountDisplayName(input));
    }
  });

  it("keeps the fixed order: name, then email, then the provider", () => {
    expect(ui.accountDisplayName({ accountName: "Work", email: "a@b.c", providerName: "xAI" })).toBe("Work");
    expect(ui.accountDisplayName({ email: "a@b.c", providerName: "xAI" })).toBe("a@b.c");
    expect(ui.accountDisplayName({ providerName: "xAI" })).toBe("xAI");
  });
});
