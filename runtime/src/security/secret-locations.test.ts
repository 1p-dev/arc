import { describe, expect, it } from "vitest";
import { pathIsSecretLocation } from "./secret-locations.js";

// Frank, 27 Nov 2026 14:26, "Secret places only": these go to his card when taken-on work reads them.
describe("pathIsSecretLocation", () => {
  it.each([
    "~/.ssh/id_ed25519",
    "<home>\\.SSH\\config",
    "<home>/.gnupg/private-keys-v1.d/x.key",
    "<home>/.1p/1p.json",
    "<home>/.player-one/vault/x",
    "<home>/.config/gh/hosts.yml",
    "<home>/project/.env",
    "<home>/project/.env.local",
    "<home>/notes/../.ssh/known_hosts",
    "<home>\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies",
    "<home>/Library/Keychains/login.keychain-db",
    "<home>/.mozilla/firefox/abc.default/logins.json",
    "<home>/.password-store/bank.gpg",
    // Windows: an 8.3 short name, trailing dots and spaces, and a stream name all open the same place.
    "<home>\\SSH~1\\id_rsa",
    "<home>\\AWS~1\\credentials",
    "<home>\\.ssh.\\id_rsa",
    "<home>\\.ssh .\\id_rsa",
    "<home>\\.ssh:$DATA\\id_rsa",
    // Agent and harness sign-ins, keyrings, shell histories, VS Code's secret store (the review of #511).
    "<home>/.claude/.credentials.json",
    "<home>/.codex/auth.json",
    "<home>/.gemini/oauth_creds.json",
    "<home>/.cursor/mcp.json",
    "<home>/.local/share/keyrings/login.keyring",
    "<home>/.bash_history",
    "<home>/.zsh_history",
    "<home>/.python_history",
    "<home>\\AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt",
    "<home>\\AppData\\Roaming\\Code\\User\\globalStorage\\state.vscdb",
    // The review of #511, 14:48: short names with an extension, a loose key, gh on Windows, more browsers.
    "<home>\\project\\ENV~1.LOC",
    "<home>\\Documents\\PASSWO~1.KDB",
    "~/Desktop/id_rsa",
    "<home>/backup/id_ed25519_sk",
    "<home>\\AppData\\Roaming\\GitHub CLI\\hosts.yml",
    "<home>\\AppData\\Local\\Vivaldi\\User Data\\Default\\Cookies",
    "<home>\\AppData\\Local\\Yandex\\YandexBrowser\\User Data\\Default",
    "<home>/Library/Application Support/Arc/User Data/Default",
    "<home>\\AppData\\Local\\Packages\\TheBrowserCompany.Arc_ttt1ap7aakyb4\\LocalCache",
  ])("names a place credentials are kept: %s", (path) => {
    expect(pathIsSecretLocation(path)).toBe(true);
  });

  it.each([
    "<home>/notes.txt",
    "<home>/projects",
    "<home>\\Documents\\report.docx",
    "<home>/src/app/config.ts",
    "<home>/history/2025.md",
    "<home>/Desktop/id_rsa_notes.md",
    "<home>/projects/arc-ui/README.md",
    "",
  ])("leaves an ordinary path alone: %s", (path) => {
    expect(pathIsSecretLocation(path)).toBe(false);
  });

  it("reads nothing into a value that is not a path", () => {
    expect(pathIsSecretLocation(undefined)).toBe(false);
    expect(pathIsSecretLocation(42)).toBe(false);
  });
});
