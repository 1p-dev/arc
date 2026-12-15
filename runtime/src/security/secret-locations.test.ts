import { describe, expect, it } from "vitest";
import { pathIsSecretLocation } from "./secret-locations.js";

// Frank, 27 Nov 2026 14:26, "Secret places only": these go to his card when taken-on work reads them.
describe("pathIsSecretLocation", () => {
  it.each([
    "~/.ssh/id_ed25519",
    "C:\\Users\\operator\\.SSH\\config",
    "/home/operator/.gnupg/private-keys-v1.d/x.key",
    "/home/operator/.1p/1p.json",
    "/home/operator/.player-one/vault/x",
    "/home/operator/.config/gh/hosts.yml",
    "/home/operator/project/.env",
    "/home/operator/project/.env.local",
    "/home/operator/notes/../.ssh/known_hosts",
    "C:\\Users\\operator\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies",
    "/Users/operator/Library/Keychains/login.keychain-db",
    "/home/operator/.mozilla/firefox/abc.default/logins.json",
    "/home/operator/.password-store/bank.gpg",
    // Windows: an 8.3 short name, trailing dots and spaces, and a stream name all open the same place.
    "C:\\Users\\operator\\SSH~1\\id_rsa",
    "C:\\Users\\operator\\AWS~1\\credentials",
    "C:\\Users\\operator\\.ssh.\\id_rsa",
    "C:\\Users\\operator\\.ssh .\\id_rsa",
    "C:\\Users\\operator\\.ssh:$DATA\\id_rsa",
    // Agent and harness sign-ins, keyrings, shell histories, VS Code's secret store (the review of #511).
    "/home/operator/.claude/.credentials.json",
    "/home/operator/.codex/auth.json",
    "/home/operator/.gemini/oauth_creds.json",
    "/home/operator/.cursor/mcp.json",
    "/home/operator/.local/share/keyrings/login.keyring",
    "/home/operator/.bash_history",
    "/home/operator/.zsh_history",
    "/home/operator/.python_history",
    "C:\\Users\\operator\\AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt",
    "C:\\Users\\operator\\AppData\\Roaming\\Code\\User\\globalStorage\\state.vscdb",
    // The review of #511, 14:48: short names with an extension, a loose key, gh on Windows, more browsers.
    "C:\\Users\\operator\\project\\ENV~1.LOC",
    "C:\\Users\\operator\\Documents\\PASSWO~1.KDB",
    "~/Desktop/id_rsa",
    "/home/operator/backup/id_ed25519_sk",
    "C:\\Users\\operator\\AppData\\Roaming\\GitHub CLI\\hosts.yml",
    "C:\\Users\\operator\\AppData\\Local\\Vivaldi\\User Data\\Default\\Cookies",
    "C:\\Users\\operator\\AppData\\Local\\Yandex\\YandexBrowser\\User Data\\Default",
    "/Users/operator/Library/Application Support/Arc/User Data/Default",
    "C:\\Users\\operator\\AppData\\Local\\Packages\\TheBrowserCompany.Arc_ttt1ap7aakyb4\\LocalCache",
  ])("names a place credentials are kept: %s", (path) => {
    expect(pathIsSecretLocation(path)).toBe(true);
  });

  it.each([
    "/home/operator/notes.txt",
    "/home/operator/projects",
    "C:\\Users\\operator\\Documents\\report.docx",
    "/home/operator/src/app/config.ts",
    "/home/operator/history/2025.md",
    "/home/operator/Desktop/id_rsa_notes.md",
    "/home/operator/projects/arc-ui/README.md",
    "",
  ])("leaves an ordinary path alone: %s", (path) => {
    expect(pathIsSecretLocation(path)).toBe(false);
  });

  it("reads nothing into a value that is not a path", () => {
    expect(pathIsSecretLocation(undefined)).toBe(false);
    expect(pathIsSecretLocation(42)).toBe(false);
  });
});
