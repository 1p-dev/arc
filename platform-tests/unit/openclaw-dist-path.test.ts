import { describe, expect, it } from "vitest";
import { resolveEasyDistDir } from "../../runtime/src/platform/dist-path.js";

describe("resolveEasyDistDir package name", () => {
  /** Records which specifiers were asked for, in order. */
  function recorder(answers: Record<string, string>) {
    const asked: string[] = [];
    const resolve = (specifier: string) => {
      asked.push(specifier);
      const hit = answers[specifier];
      if (!hit) throw new Error(`Cannot find package '${specifier}'`);
      return hit;
    };
    return { asked, resolve };
  }

  it("asks for `easy` first -- the package name since R1 step 4", () => {
    const { asked, resolve } = recorder({
      easy: "/app/node_modules/easy/dist/index.js",
      openclaw: "/app/node_modules/openclaw/dist/index.js",
    });
    expect(resolveEasyDistDir(resolve)).toBe("/app/node_modules/easy/dist");
    // Both names resolve on a current image; the new one has to win, or the
    // alias becomes the authority and outlives the release it was kept for.
    expect(asked).toEqual(["easy"]);
  });

  it("falls back to `openclaw` on an image built before the rename", () => {
    const { asked, resolve } = recorder({
      openclaw: "/app/node_modules/openclaw/dist/index.js",
    });
    expect(resolveEasyDistDir(resolve)).toBe("/app/node_modules/openclaw/dist");
    expect(asked).toEqual(["easy", "openclaw"]);
  });

  it("still reaches the process entry point when neither name resolves", () => {
    const { asked, resolve } = recorder({});
    expect(resolveEasyDistDir(resolve, "/home/operator/easy-g1/dist/entry.js")).toBe(
      "/home/operator/easy-g1/dist",
    );
    expect(asked).toEqual(["easy", "openclaw"]);
  });
});

describe("resolveEasyDistDir", () => {
  it("uses the resolved package entry for a native npm install", () => {
    expect(
      resolveEasyDistDir(
        () => "/home/operator/.npm-global/lib/node_modules/openclaw/dist/index.js",
        "/app/openclaw.mjs",
      ),
    ).toBe("/home/operator/.npm-global/lib/node_modules/openclaw/dist");
  });

  it("uses the package root when the resolved entry is outside dist", () => {
    // Both launchers: `easy.mjs` is what the image runs since plan step 1.3,
    // and `openclaw.mjs` is the shim beside it that older layouts still name.
    expect(resolveEasyDistDir(() => "/app/easy.mjs")).toBe("/app/dist");
    expect(resolveEasyDistDir(() => "/app/openclaw.mjs")).toBe("/app/dist");
  });

  it("falls back to a native process entry when package resolution fails", () => {
    expect(
      resolveEasyDistDir(() => {
        throw new Error("not found");
      }, "/home/operator/openclaw-g1/dist/entry.js"),
    ).toBe("/home/operator/openclaw-g1/dist");
  });

  it("preserves Windows install paths during local development", () => {
    expect(resolveEasyDistDir(() => String.raw`C:\Users\operator\openclaw\dist\index.js`)).toBe(
      String.raw`C:\Users\operator\openclaw\dist`,
    );
  });

  it("retains the Docker fallback when no runtime path can be resolved", () => {
    expect(
      resolveEasyDistDir(() => {
        throw new Error("not found");
      }),
    ).toBe("/app/dist");
  });
});
