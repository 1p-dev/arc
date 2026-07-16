import { describe, expect, it } from "vitest";
import { resolveOpenClawDistDir } from "../../plugin/src/openclaw-dist-path.js";

describe("resolveOpenClawDistDir", () => {
  it("uses the resolved package entry for a native npm install", () => {
    expect(
      resolveOpenClawDistDir(
        () => "/home/operator/.npm-global/lib/node_modules/openclaw/dist/index.js",
        "/app/openclaw.mjs",
      ),
    ).toBe("/home/operator/.npm-global/lib/node_modules/openclaw/dist");
  });

  it("uses the package root when the resolved entry is outside dist", () => {
    expect(resolveOpenClawDistDir(() => "/app/openclaw.mjs")).toBe("/app/dist");
  });

  it("falls back to a native process entry when package resolution fails", () => {
    expect(
      resolveOpenClawDistDir(() => {
        throw new Error("not found");
      }, "/home/operator/openclaw-g1/dist/entry.js"),
    ).toBe("/home/operator/openclaw-g1/dist");
  });

  it("preserves Windows install paths during local development", () => {
    expect(resolveOpenClawDistDir(() => String.raw`C:\Users\operator\openclaw\dist\index.js`)).toBe(
      String.raw`C:\Users\operator\openclaw\dist`,
    );
  });

  it("retains the Docker fallback when no runtime path can be resolved", () => {
    expect(
      resolveOpenClawDistDir(() => {
        throw new Error("not found");
      }),
    ).toBe("/app/dist");
  });
});
