import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { BrowserTargetUnresponsiveError } from "./errors.js";
import { withRendererDiagnosis } from "./pw-session.js";

const page = { url: () => "https://example.test/editor" } as unknown as Page;

function playwrightTimeout(message: string): Error {
  const err = new Error(message);
  err.name = "TimeoutError";
  return err;
}

describe("withRendererDiagnosis (#625)", () => {
  it("turns a Playwright timeout into the renderer diagnosis naming the page and the step", async () => {
    const run = withRendererDiagnosis({
      page,
      step: "ariaSnapshot",
      waitedMs: 5000,
      run: async () => {
        throw playwrightTimeout("page.ariaSnapshot: Timeout 5000ms exceeded.");
      },
    });

    await expect(run).rejects.toBeInstanceOf(BrowserTargetUnresponsiveError);
    await expect(run).rejects.toThrow(
      /^page https:\/\/example\.test\/editor is not answering: its renderer gave no reply to ariaSnapshot within 5s/,
    );
    await expect(run).rejects.toThrow(/Reload or close that tab/);
    await expect(run).rejects.toMatchObject({ status: 504 });
  });

  it("recognises the timeout by its message when the name is lost", async () => {
    const run = withRendererDiagnosis({
      page,
      step: "screenshot",
      waitedMs: 30_000,
      run: async () => {
        throw new Error("page.screenshot: Timeout 30000ms exceeded.");
      },
    });

    await expect(run).rejects.toThrow(/gave no reply to screenshot within 30s/);
  });

  it("passes every other error through untouched, and the result when there is none", async () => {
    const other = new Error("Execution context was destroyed");
    await expect(
      withRendererDiagnosis({
        page,
        step: "ariaSnapshot",
        waitedMs: 5000,
        run: async () => {
          throw other;
        },
      }),
    ).rejects.toBe(other);
    await expect(
      withRendererDiagnosis({ page, step: "ariaSnapshot", waitedMs: 5000, run: async () => "ok" }),
    ).resolves.toBe("ok");
  });
});
