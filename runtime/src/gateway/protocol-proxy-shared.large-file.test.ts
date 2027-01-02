/**
 * The proxy's check of an image's base64 data goes through the shared piece check, so that it does not depend on how the
 * engine runs a pattern over 4 million characters or more (see `unoptimized-regexp-child.ts`).
 */
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { inChild, runtimeModuleUrl, SIX_MILLION_BASE64 } from "../../test/helpers/unoptimized-regexp-child.js";

describe("a proxied image of 6 million characters where patterns are not optimized", () => {
  it(
    "takes it, and still refuses a wrong text",
    () => {
      const script = `const { addBase64Image } = await import(${runtimeModuleUrl("src/gateway/protocol-proxy-shared.ts")});
      ${SIX_MILLION_BASE64}
      const add = (text) => {
        try {
          const budget = { count: 0, bytes: 0 };
          return addBase64Image({ data: text, mimeType: "image/png", budget, label: "image" }).data.length;
        } catch (error) {
          return error.status + (error.message.includes("valid base64") ? " not base64" : " " + error.message);
        }
      };
      console.log(add(data), "|", add(data + "!"), "|", add(data + "=="), "|", add(data + "=A"));
      process.exit(0);`;

      expect(inChild(script)).toBe("6000000 | 400 not base64 | 6000002 | 400 not base64");
    },
    scaleTestTimeout(120_000),
  );
});
