import { describe, expect, it } from "vitest";
import { resolvePlayerOneDistDir } from "../../runtime/src/platform/dist-path.js";

describe("resolvePlayerOneDistDir package name", () => {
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
      easy: "/app/node_modules/player-one/dist/index.js",
      openclaw: "/app/node_modules/player-one/dist/index.js",
    });
    expect(resolvePlayerOneDistDir(resolve)).toBe("/app/node_modules/player-one/dist");
    // Both names resolve on a current image; the new one has to win, or the
    // alias becomes the authority and outlives the release it was kept for.
    expect(asked).toEqual(["easy"]);
  });

  it("falls back to `openclaw` on an image built before the rename", () => {
    const { asked, resolve } = recorder({
      openclaw: "/app/node_modules/player-one/dist/index.js",
    });
    expect(resolvePlayerOneDistDir(resolve)).toBe("/app/node_modules/player-one/dist");
    expect(asked).toEqual(["easy", "openclaw"]);
  });

  it("still reaches the process entry point when neither name resolves", () => {
    const { asked, resolve } = recorder({});
    expect(resolvePlayerOneDistDir(resolve, "/home/operator/player-one-g1/dist/entry.js")).toBe(
      "/home/operator/player-one-g1/dist",
    );
    expect(asked).toEqual(["easy", "openclaw"]);
  });
});

describe("resolvePlayerOneDistDir", () => {
  it("uses the resolved package entry for a native npm install", () => {
    expect(
      resolvePlayerOneDistDir(
        () => "/home/operator/.npm-global/lib/node_modules/player-one/dist/index.js",
        "/app/1p.mjs",
      ),
    ).toBe("/home/operator/.npm-global/lib/node_modules/player-one/dist");
  });

  it("uses the package root when the resolved entry is outside dist", () => {
    // Both launchers: `1p.mjs` is what the image runs since plan step 1.3,
    // and `1p.mjs` is the shim beside it that older layouts still name.
    expect(resolvePlayerOneDistDir(() => "/app/1p.mjs")).toBe("/app/dist");
    expect(resolvePlayerOneDistDir(() => "/app/1p.mjs")).toBe("/app/dist");
  });

  it("falls back to a native process entry when package resolution fails", () => {
    expect(
      resolvePlayerOneDistDir(() => {
        throw new Error("not found");
      }, "/home/operator/player-one-g1/dist/entry.js"),
    ).toBe("/home/operator/player-one-g1/dist");
  });

  it("preserves Windows install paths during local development", () => {
    expect(resolvePlayerOneDistDir(() => String.raw`C:\Users\operator\openclaw\dist\index.js`)).toBe(
      String.raw`C:\Users\operator\openclaw\dist`,
    );
  });

  it("retains the Docker fallback when no runtime path can be resolved", () => {
    expect(
      resolvePlayerOneDistDir(() => {
        throw new Error("not found");
      }),
    ).toBe("/app/dist");
  });
});
