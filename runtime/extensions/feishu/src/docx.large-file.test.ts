/**
 * A picture given to a Feishu document as a data URI or plain base64 of about 3.1 MB or more failed with "Maximum call
 * stack size exceeded" in a process that has compiled much code. The child process shows it (see
 * `unoptimized-regexp-child.ts`).
 */
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import { inChild, runtimeModuleUrl, SIX_MILLION_BASE64 } from "../../../test/helpers/unoptimized-regexp-child.js";

describe("a Feishu picture of 6 million characters where patterns are not optimized", () => {
  it(
    "takes it, and still refuses a wrong text",
    () => {
      const script = `const { resolveUploadInput } = await import(${runtimeModuleUrl("extensions/feishu/src/docx.ts")});
      ${SIX_MILLION_BASE64}
      const resolve = async (image) => {
        try {
          return (await resolveUploadInput({}, undefined, undefined, 10_000_000, undefined, image)).buffer.length;
        } catch (error) {
          return error.message.slice(0, 12);
        }
      };
      console.log(
        await resolve("data:image/png;base64," + data),
        await resolve(data),
        await resolve(data + "===="),
        await resolve("data:image/png;base64," + data + "!"),
        await resolve(data + "!"),
        await resolve(data + "=A"),
        await resolve("=" + data),
      );
      process.exit(0);`;

      // "====" at the end is taken as it always was; "=" before another character, or at the start, is not.
      expect(inChild(script)).toBe("4500000 4500000 4500000 Invalid data Invalid base Invalid base Invalid base");
    },
    scaleTestTimeout(120_000),
  );
});
