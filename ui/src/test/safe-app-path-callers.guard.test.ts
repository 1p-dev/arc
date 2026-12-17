import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * An agent's `page.navigate` path reaches the page in three places. The chat workspace is tested by behaviour
 * (chat-workspace-preview-url.test.tsx); the Help panel and the onboarding gate are too heavy to render for one
 * check, so this guard holds them to the one helper, safeAppPath, and keeps the old, weaker check from coming back.
 */
const read = (path: string) => readFileSync(path, "utf8");

describe("page.navigate paths go through safeAppPath", () => {
  it("the Help panel navigates only to what safeAppPath returns", () => {
    const panel = read("src/site-assist/SiteAssistPanel.tsx");
    expect(panel).toMatch(/const target = safeAppPath\(path\);\s*if \(target\) navigate\(target\);/);
  });

  it("the onboarding gate moves the URL only to what safeAppPath returns", () => {
    const gate = read("src/components/setup/BootstrapGate.tsx");
    expect(gate).toMatch(/const target = safeAppPath\(path\);\s*if \(target\) \{\s*try \{ window\.history\.replaceState\(null, "", target\);/);
  });

  it("the chat workspace passes on only what safeAppPath returns", () => {
    const workspace = read("src/components/chat-artifacts/ChatArtifactWorkspace.tsx");
    expect(workspace).toMatch(/const target = safeAppPath\(path\);\s*if \(target\) \{\s*if \(onPageNavigate\) onPageNavigate\(target\);\s*else navigate\(target\);/);
  });

  it("there is one check: the old one is gone", () => {
    expect(existsSync("src/lib/safe-ui-path.ts")).toBe(false);
    for (const file of ["src/site-assist/SiteAssistPanel.tsx", "src/components/setup/BootstrapGate.tsx", "src/components/chat-artifacts/ChatArtifactWorkspace.tsx"]) {
      expect(read(file)).not.toContain("isSafeUiPath");
    }
  });
});
