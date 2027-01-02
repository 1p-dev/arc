/**
 * A chat with one picture over about 3.1 MB could not be answered any more: Arc's check of its characters ended in
 * "Maximum call stack size exceeded". Only in a process that has compiled much code, where the engine stops optimizing
 * new patterns, so a small test process never showed it. Hence the child processes here.
 */
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import {
  inChild,
  runtimeModuleUrl,
  SIX_MILLION_BASE64 as SIX_MILLION,
} from "../../test/helpers/unoptimized-regexp-child.js";

const moduleUrl = (file: string) => runtimeModuleUrl(`src/${file}`);

describe("file data of 6 million characters where patterns are not optimized", () => {
  it(
    "passes the picture check of a chat's history",
    () => {
      const script = `const { canonicalizeBase64 } = await import(${moduleUrl("media/base64.ts")});
      ${SIX_MILLION}
      console.log(canonicalizeBase64(data) === data, canonicalizeBase64(data + "!AA=") === undefined);`;

      expect(inChild(script)).toBe("true true");
    },
    scaleTestTimeout(120_000),
  );

  it(
    "passes the check of a file sent with a message, a helper's file and a picture given as a data URL",
    () => {
      const script = `const { parseMessageWithAttachments } = await import(${moduleUrl("gateway/chat-attachments.ts")});
      const { decodeStrictBase64 } = await import(${moduleUrl("agents/subagent-attachments.ts")});
      const { decodeDataUrl } = await import(${moduleUrl("agents/tools/image-tool.helpers.ts")});
      ${SIX_MILLION}
      const sent = await parseMessageWithAttachments("look", [
        { type: "image", mimeType: "image/png", fileName: "a.png", content: data },
      ]);
      console.log(
        sent.images.length,
        decodeStrictBase64(data, 9_000_000)?.length,
        decodeDataUrl("data:image/png;base64," + data).buffer.length,
      );
      process.exit(0);`;

      expect(inChild(script)).toBe("1 4500000 4500000");
    },
    scaleTestTimeout(120_000),
  );

  // Both checks on one picture in one process, with no engine flag: the process is loaded until the old check fails.
  it(
    "answers where the check it replaced fails, in one process loaded like a busy gateway",
    () => {
      const script = `const { canonicalizeBase64 } = await import(${moduleUrl("media/base64.ts")});
      ${SIX_MILLION}
      const kept = [];
      const text = "zq ".repeat(700);
      // Each copy is a pattern of its own, so it is compiled in the state the process is in now.
      const oldCheckFails = (n) => {
        try {
          new RegExp("^[A-Za-z0-9+/]+={0,2}$(?:|x" + n + ")").test(data);
          return false;
        } catch (error) {
          return error instanceof RangeError;
        }
      };
      let failsNow = false;
      for (let n = 0; n < 40_000 && !failsNow; n += 1) {
        const other = new RegExp("(?:(alpha" + n + "|be[a-m]{2,9}ta|(g+)x[^t]+ta)[ ]*[=:][ ]*([^ ]+)|(?:[a-z]+-){1,4}" + n + ")", "giu");
        other.exec(text);
        kept.push(other);
        failsNow = n % 500 === 499 && oldCheckFails(n);
      }
      if (!failsNow) {
        console.log("proves nothing: the old check never failed here");
      } else {
        const passes = canonicalizeBase64(data) === data;
        console.log("new check passes:", passes, "| old check still fails:", oldCheckFails("after"));
      }`;

      expect(inChild(script, [])).toBe("new check passes: true | old check still fails: true");
    },
    scaleTestTimeout(120_000),
  );
});
