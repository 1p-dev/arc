/**
 * A picture given to `avatar_set` as a data URL of about 3.1 MB or more failed with "Maximum call stack size exceeded"
 * in a process that has compiled much code. The child process shows it (see `unoptimized-regexp-child.ts`).
 */
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import { inChild, runtimeModuleUrl, SIX_MILLION_BASE64 } from "../../../test/helpers/unoptimized-regexp-child.js";

describe("avatar_set data URL of 6 million characters where patterns are not optimized", () => {
  it(
    "decodes it and still refuses a wrong text",
    () => {
      const script = `const { decodeDataUrl } = await import(${runtimeModuleUrl("src/agents/tools/avatar-set-tool.ts")});
      ${SIX_MILLION_BASE64}
      console.log(
        decodeDataUrl("data:image/png;base64," + data)?.length,
        decodeDataUrl("data:image/png;base64," + data + "\\n"),
        decodeDataUrl("data:text/plain;base64," + data),
        decodeDataUrl("data:image/png;" + data),
      );
      process.exit(0);`;

      expect(inChild(script)).toBe("4500000 null null null");
    },
    scaleTestTimeout(120_000),
  );
});
