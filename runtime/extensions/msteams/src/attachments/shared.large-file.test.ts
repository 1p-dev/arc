/**
 * A picture inside the HTML of a Teams message of about 4.2 million characters or more failed with "Maximum call stack
 * size exceeded" in a process that has compiled much code. The child process shows it (see
 * `unoptimized-regexp-child.ts`).
 */
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";
import { inChild, runtimeModuleUrl, SIX_MILLION_BASE64 } from "../../../../test/helpers/unoptimized-regexp-child.js";

describe("a Teams message picture of 6 million characters where patterns are not optimized", () => {
  it(
    "finds the picture, and still skips what is not one",
    () => {
      const script = `const { extractInlineImageCandidates } = await import(${runtimeModuleUrl("extensions/msteams/src/attachments/shared.ts")});
      ${SIX_MILLION_BASE64}
      const found = (html) =>
        extractInlineImageCandidates([{ contentType: "text/html", content: html }]).map((c) => c.data?.length ?? c.url);
      console.log(
        JSON.stringify([
        found('<p>hi</p><img style="width:1px" src="data:image/png;base64,' + data + '" alt="a">'),
        // Not an img tag with a src: nothing, as before (the tag name must be followed by something before "src=").
        found('<imgsrc="data:image/png;base64,' + data + '">'),
        found('<img src="">'),
        // Not base64: nothing.
        found('<img src="data:image/png,' + data + '">'),
        ]),
      );
      process.exit(0);`;

      expect(inChild(script)).toBe("[[4500000],[],[],[]]");
    },
    scaleTestTimeout(120_000),
  );
});
