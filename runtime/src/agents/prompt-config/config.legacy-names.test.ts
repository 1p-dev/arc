import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_SKILL_IDS } from "../../canon/legacy-names.js";
import { PROMPT_CONFIG_FILENAME, readPromptConfig } from "./config.js";

const OLD_SYSTEM_SKILL = Object.entries(LEGACY_SKILL_IDS).find(([, next]) => next === "player-one-system")?.[0] ?? "";

describe("a prompt-config.json an older build wrote", () => {
  it("reads a shipped skill under the id it ships under now", async () => {
    expect(OLD_SYSTEM_SKILL).not.toBe("");
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-config-legacy-"));
    fs.writeFileSync(
      path.join(workspace, PROMPT_CONFIG_FILENAME),
      JSON.stringify({
        version: 2,
        basePrompt: { mode: "custom" },
        skills: { forceLoaded: [OLD_SYSTEM_SKILL], hinted: [OLD_SYSTEM_SKILL, "player-one-system", "my-own-skill"] },
      }),
    );
    const config = await readPromptConfig(workspace);
    expect(config?.skills?.forceLoaded).toEqual(["player-one-system"]);
    // The old and new ids name one skill, so it is listed once; the
    // operator's own skill is left as it is.
    expect(config?.skills?.hinted).toEqual(["player-one-system", "my-own-skill"]);
  });
});
