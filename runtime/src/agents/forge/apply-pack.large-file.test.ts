/**
 * A pack's picture given as a data URL of about 3.1 MB or more failed with "Maximum call stack size exceeded" in a
 * process that has compiled much code. The child process shows it (see `unoptimized-regexp-child.ts`).
 */
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import { inChild, runtimeModuleUrl, SIX_MILLION_BASE64 } from "../../../test/helpers/unoptimized-regexp-child.js";

describe("a pack's picture of 6 million characters where patterns are not optimized", () => {
  it(
    "decodes it and still refuses a wrong text",
    () => {
      const script = `const { decodePackAvatarDataUrl } = await import(${runtimeModuleUrl("src/agents/forge/apply-pack.ts")});
      ${SIX_MILLION_BASE64}
      console.log(
        decodePackAvatarDataUrl("data:image/png;base64," + data)?.length,
        decodePackAvatarDataUrl("data:image/png;base64," + data + "\\n"),
        decodePackAvatarDataUrl("data:image/png;" + data),
        decodePackAvatarDataUrl("image/png;base64," + data),
      );
      process.exit(0);`;

      expect(inChild(script)).toBe("4500000 null null null");
    },
    scaleTestTimeout(120_000),
  );
});
