/**
 * A thought signature over 4 million characters failed with "Maximum call stack size exceeded" in a process that has
 * compiled much code. The child process shows it (see `unoptimized-regexp-child.ts`).
 */
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import { inChild, runtimeModuleUrl, SIX_MILLION_BASE64 } from "../../../test/helpers/unoptimized-regexp-child.js";

describe("a thought signature of 6 million characters where patterns are not optimized", () => {
  it(
    "keeps a base64 one, and still strips one that is not",
    () => {
      const script = `const { stripThoughtSignatures } = await import(${runtimeModuleUrl("src/agents/pi-embedded-helpers/bootstrap.ts")});
      ${SIX_MILLION_BASE64}
      const kept = (signature) =>
        "thought_signature" in stripThoughtSignatures([{ type: "thinking", thought_signature: signature }], { allowBase64Only: true })[0];
      console.log(kept(data), kept(data + "!"), kept(data + " "));
      process.exit(0);`;

      // A space at the end is trimmed, as before.
      expect(inChild(script)).toBe("true false true");
    },
    scaleTestTimeout(120_000),
  );
});
