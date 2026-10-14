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

  it("asks for the `player-one` package", () => {
    const { asked, resolve } = recorder({
      "player-one": "/app/node_modules/player-one/dist/index.js",
    });
    expect(resolvePlayerOneDistDir(resolve)).toBe("/app/node_modules/player-one/dist");
    expect(asked).toEqual(["player-one"]);
  });

  it("still reaches the process entry point when the package does not resolve", () => {
    const { asked, resolve } = recorder({});
    expect(resolvePlayerOneDistDir(resolve, "/home/operator/player-one-g1/dist/entry.js")).toBe(
      "/home/operator/player-one-g1/dist",
    );
    expect(asked).toEqual(["player-one"]);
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
    expect(resolvePlayerOneDistDir(() => String.raw`C:\Users\operator\player-one\dist\index.js`)).toBe(
      String.raw`C:\Users\operator\player-one\dist`,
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
