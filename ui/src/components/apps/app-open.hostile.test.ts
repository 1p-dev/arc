import { describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";
import { createAppOpener, pageOpenCheck, readAppOpen, type AppOpenAsk } from "./app-open";

/**
 * Review of #195 at f4d6f83b90, the page's side of an open (`app-open.ts`): a job must be in the app's project, an app
 * cannot move the person's main pane without the person's hand on it, and an id may not name another route.
 */

const res = (payload: unknown, ok = true): ResponseFrame => ({ type: "res", id: "1", ok, payload }) as ResponseFrame;
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

describe("a job open is checked against the app's project", () => {
  /** `job.get` carries no project: a job's project is the link `project.links.list` holds (the fence reads the same). */
  function pageWith(links: Array<{ entityId: string }> | "error", job: unknown = { id: "j" }) {
    const request = vi.fn(async (method: string) => {
      if (method === "job.get") return res({ job });
      if (method === "project.links.list") return links === "error" ? res({ message: "no" }, false) : res({ links });
      return res({}, false);
    });
    return { request, check: pageOpenCheck(request, "proj-a") };
  }

  it("refuses a job another project holds, though job.get finds it", async () => {
    const { check, request } = pageWith([{ entityId: "other-job" }]);
    expect(await check({ kind: "job", ref: "j" })).toBe(false);
    expect(request).toHaveBeenCalledWith("project.links.list", { projectId: "proj-a", entityType: "job" });
  });

  it("opens a job the app's project holds", async () => {
    const { check } = pageWith([{ entityId: "j" }]);
    expect(await check({ kind: "job", ref: "j" })).toBe(true);
  });

  it("refuses when the project's links cannot be read", async () => {
    const { check } = pageWith("error");
    expect(await check({ kind: "job", ref: "j" })).toBe(false);
  });

  it("refuses a job job.get does not find, whatever the links say", async () => {
    const { check } = pageWith([{ entityId: "j" }], null);
    expect(await check({ kind: "job", ref: "j" })).toBe(false);
  });
});

describe("an open needs the person's hand on the page", () => {
  const ask: AppOpenAsk = { kind: "chat", ref: "agent:main:main" };

  it("opens nothing for 20 asks over 20 microtasks with no user activation", async () => {
    const open = vi.fn();
    const opener = createAppOpener({ inFrame: () => true, check: async () => true, open, active: () => false });
    for (let i = 0; i < 20; i += 1) {
      opener(ask);
      await Promise.resolve();
    }
    await settle();
    expect(open).not.toHaveBeenCalled();
  });

  it("opens at most once for 20 asks over 20 microtasks with activation, however fast the check answers", async () => {
    const open = vi.fn();
    const opener = createAppOpener({ inFrame: () => true, check: async () => true, open, active: () => true });
    for (let i = 0; i < 20; i += 1) {
      opener(ask);
      await Promise.resolve();
    }
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("takes the next ask once a second has passed, and not before", async () => {
    let now = 10_000;
    const open = vi.fn();
    const opener = createAppOpener({ inFrame: () => true, check: async () => true, open, active: () => true, now: () => now });
    opener(ask);
    await settle();
    now += 999;
    opener({ kind: "chat", ref: "agent:main:other" });
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
    now += 1;
    opener({ kind: "chat", ref: "agent:main:other" });
    await settle();
    expect(open.mock.calls.map(([asked]) => asked.ref)).toEqual(["agent:main:main", "agent:main:other"]);
  });

  it("drops an ask whose check outlasted the activation", async () => {
    let active = true;
    const open = vi.fn();
    const opener = createAppOpener({ inFrame: () => true,
      check: async () => {
        active = false;
        return true;
      },
      open,
      active: () => active,
    });
    opener(ask);
    await settle();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("a link needs the person's hand as every open does (A-1126-29)", () => {
  const link: AppOpenAsk = { kind: "link", ref: "https://example.com/" };
  /** The page's real check, on a connection that would answer anything: a link asks it nothing. */
  const realCheck = () => {
    const request = vi.fn(async () => res({}));
    return { request, check: pageOpenCheck(request, "proj-a") };
  };

  it("opens nothing for 20 links over 20 microtasks with no user activation, and asks nothing", async () => {
    const { request, check } = realCheck();
    const open = vi.fn();
    const opener = createAppOpener({ inFrame: () => true, check, open, active: () => false });
    for (let i = 0; i < 20; i += 1) {
      opener(link);
      await Promise.resolve();
    }
    await settle();
    expect(open).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("opens one link for 20 asks with activation: one at a time and one a second, though its check answers at once", async () => {
    const { request, check } = realCheck();
    let now = 10_000;
    const open = vi.fn();
    const opener = createAppOpener({ inFrame: () => true, check, open, active: () => true, now: () => now });
    for (let i = 0; i < 20; i += 1) {
      opener({ kind: "link", ref: `https://example.com/${i}` });
      await Promise.resolve();
    }
    await settle();
    expect(open.mock.calls).toEqual([[{ kind: "link", ref: "https://example.com/0" }]]);
    now += 999;
    opener(link);
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
    now += 1;
    opener(link);
    await settle();
    expect(open).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
  });

  it("shares the one-a-second gap with the other kinds: a link straight after a chat is dropped", async () => {
    let now = 10_000;
    const open = vi.fn();
    const opener = createAppOpener({ inFrame: () => true, check: async () => true, open, active: () => true, now: () => now });
    opener({ kind: "chat", ref: "agent:main:main" });
    await settle();
    now += 500;
    opener(link);
    await settle();
    expect(open.mock.calls).toEqual([[{ kind: "chat", ref: "agent:main:main" }]]);
  });

  it("drops a link when the activation has lapsed by the time its check answers", async () => {
    let active = true;
    const open = vi.fn();
    const opener = createAppOpener({ inFrame: () => true,
      check: async () => {
        active = false;
        return true;
      },
      open,
      active: () => active,
    });
    opener(link);
    await settle();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("an id never names another route", () => {
  it.each([
    ["the all-agents page", { t: "open", kind: "agent", ref: "all" }],
    ["the all-agents page in capitals", { t: "open", kind: "agent", ref: "ALL" }],
    ["the all-agents page via new-chat", { t: "open", kind: "new-chat", ref: "all", prompt: "Help" }],
    ["the jobs view route", { t: "open", kind: "job", ref: "view" }],
  ])("reads %s as no open", (_why, message) => {
    expect(readAppOpen(message)).toBeNull();
  });

  it("still reads an ordinary agent and job id", () => {
    expect(readAppOpen({ t: "open", kind: "agent", ref: "arc-coder" })).toEqual({ kind: "agent", ref: "arc-coder" });
    expect(readAppOpen({ t: "open", kind: "job", ref: "job_1" })).toEqual({ kind: "job", ref: "job_1" });
  });
});

// 5d06abdb's review of #404 (26 Nov 2026): the page's activation comes from a press anywhere in Arc, so a hostile app
// opened five tabs while the person typed in the chat composer. An ask is taken only while this app's frame has focus.
describe("a press outside the app's frame", () => {
  const chat = { kind: "chat" as const, ref: "agent:main:main" };
  const page = { kind: "link" as const, ref: "https://example.com/x" };

  it("opens nothing: activation from a keystroke in the composer is not this app's press, for a chat or a link", async () => {
    const open = vi.fn();
    let now = 0;
    const opener = createAppOpener({ check: async () => true, open, active: () => true, inFrame: () => false, now: () => (now += 1500) });
    opener(chat);
    opener(page);
    await Promise.resolve();
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
  });

  it("drops an ask when the focus left the app's frame by the time its check answers", async () => {
    let inFrame = true;
    const open = vi.fn();
    const opener = createAppOpener({
      check: async () => {
        inFrame = false;
        return true;
      },
      open,
      active: () => true,
      inFrame: () => inFrame,
    });
    opener(page);
    await Promise.resolve();
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
  });
});
