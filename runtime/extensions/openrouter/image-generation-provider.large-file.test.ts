/**
 * A picture made through OpenRouter that comes back over about 3.1 MB failed with "Maximum call stack size exceeded"
 * in a process that has compiled much code. The child processes show it (see `unoptimized-regexp-child.ts`).
 */
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { inChild, runtimeModuleUrl, SIX_MILLION_BASE64 } from "../../test/helpers/unoptimized-regexp-child.js";

const providerUrl = runtimeModuleUrl("extensions/openrouter/image-generation-provider.ts");

// `answer` is the message OpenRouter sends back; the script prints how many pictures it held and their sizes.
function generate(answer: string): string {
  return `const { buildOpenRouterImageGenerationProvider } = await import(${providerUrl});
    ${SIX_MILLION_BASE64}
    const answer = ${answer};
    const fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: answer }] }) });
    try {
      const result = await buildOpenRouterImageGenerationProvider().generateImage({
        provider: "openrouter", model: "test-model", prompt: "a picture", connection: { apiKey: "k", fetch },
      });
      console.log(result.images.map((image) => image.buffer.length).join(","));
    } catch (error) {
      console.log(error.message);
    }
    process.exit(0);`;
}

describe("OpenRouter pictures of 6 million characters where patterns are not optimized", () => {
  it(
    "takes a picture given as a data URL",
    () => {
      const answer = `{ images: [{ image_url: { url: "data:image/png;base64," + data } }] }`;

      expect(inChild(generate(answer))).toBe("4500000");
    },
    scaleTestTimeout(120_000),
  );

  it(
    "takes a picture inside the text of the answer",
    () => {
      const answer = `{ content: "Here it is: data:image/png;base64," + data + " and that is all." }`;

      expect(inChild(generate(answer))).toBe("4500000");
    },
    scaleTestTimeout(120_000),
  );

  it(
    "still refuses a data URL whose text is not base64",
    () => {
      const answer = `{ images: [{ image_url: { url: "data:image/png;base64," + data + "!AA" } }] }`;

      expect(inChild(generate(answer))).toBe("OpenRouter image generation response missing image data");
    },
    scaleTestTimeout(120_000),
  );

  it(
    "still refuses a data URL that is not marked base64",
    () => {
      const answer = `{ images: [{ image_url: { url: "data:image/png;" + data } }] }`;

      expect(inChild(generate(answer))).toBe("OpenRouter image generation response missing image data");
    },
    scaleTestTimeout(120_000),
  );
});
