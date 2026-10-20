// Tests for the tagged logger.
//
// The whole value of this module is the SHAPE of the line it renders, because
// operators grep it (`grep ' job=474d0ec4'`) and logs_query filters on the
// emitted id prefixes. So the line is pinned field by field, including the
// ordering rule that makes dedup tractable: two ticks of the same event must
// produce byte-identical prefixes.

import { describe, expect, it, vi } from "vitest";
import { createTaggedLogger, getTaggedLogger, setGlobalPluginLogger } from "./tagged-log.js";

type Line = { level: "info" | "warn" | "error"; text: string };

function recorder() {
  const lines: Line[] = [];
  return {
    lines,
    base: {
      info: (m: string) => lines.push({ level: "info", text: m }),
      warn: (m: string) => lines.push({ level: "warn", text: m }),
      error: (m: string) => lines.push({ level: "error", text: m }),
    },
  };
}

describe("the rendered line", () => {
  it("leads with the component, the level and the event", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({ evt: "task-recovered" });
    expect(lines[0].text).toBe("[orch] lvl=info evt=task-recovered");
  });

  it("carries the level through to the matching sink method", () => {
    const { lines, base } = recorder();
    const log = createTaggedLogger(base, "orch");
    log.info({ evt: "a" });
    log.warn({ evt: "b" });
    log.error({ evt: "c" });
    expect(lines.map((l) => l.level)).toEqual(["info", "warn", "error"]);
    expect(lines[1].text).toContain("lvl=warn");
    expect(lines[2].text).toContain("lvl=error");
  });

  it("emits the well-known ids in a fixed order, before any custom field", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({
      evt: "tick",
      zeta: 1,
      task: "cccccccc-cccc-cccc-cccc-cccccccccccc",
      alpha: 2,
      job: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      session: "agent:main:aa:1",
      run: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    });
    expect(lines[0].text).toBe(
      "[orch] lvl=info evt=tick job=aaaaaaaa run=bbbbbbbb task=cccccccc session=agent:main:aa:1 alpha=2 zeta=1",
    );
  });

  it("sorts custom fields by key, so two ticks of one event share a prefix", () => {
    const { lines, base } = recorder();
    const log = createTaggedLogger(base, "orch");
    log.info({ evt: "tick", b: 1, a: 2 });
    log.info({ evt: "tick", a: 2, b: 1 });
    expect(lines[0].text).toBe(lines[1].text);
  });

  it("appends a free-form message last", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({ evt: "tick", n: 3 }, "nothing to do");
    expect(lines[0].text).toBe('[orch] lvl=info evt=tick n=3 "nothing to do"');
  });

  it("omits a well-known field that was not supplied", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({ evt: "tick", job: "j0b" });
    expect(lines[0].text).not.toContain("run=");
    expect(lines[0].text).not.toContain("task=");
    expect(lines[0].text).not.toContain("session=");
  });
});

describe("id shortening", () => {
  it("truncates a UUID to the eight hex chars logs_query filters on", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({
      evt: "tick",
      job: "474d0ec4-1b2c-4d5e-8f90-abcdef123456",
    });
    expect(lines[0].text).toContain("job=474d0ec4");
  });

  it("leaves a non-UUID id alone rather than mangling it", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({ evt: "tick", job: "job-recovery-sweep" });
    expect(lines[0].text).toContain("job=job-recovery-sweep");
  });

  it("does not shorten the session, which is a key and not an id", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({ evt: "tick", session: "agent:main:telegram:12345" });
    expect(lines[0].text).toContain("session=agent:main:telegram:12345");
  });
});

describe("value escaping", () => {
  it("quotes a value containing a space, an equals sign or a quote", () => {
    const { lines, base } = recorder();
    const log = createTaggedLogger(base, "orch");
    log.info({ evt: "tick", note: "two words" });
    log.info({ evt: "tick", note: "a=b" });
    log.info({ evt: "tick", note: 'say "hi"' });
    expect(lines[0].text).toContain('note="two words"');
    expect(lines[1].text).toContain('note="a=b"');
    expect(lines[2].text).toContain('note="say \\"hi\\""');
  });

  it("collapses newlines, so an LLM message cannot break line framing", () => {
    // journald frames on newlines: an un-collapsed multi-line value would be
    // read as several log records, one of them without the event prefix.
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({ evt: "tick" }, "first\nsecond\n\n  third");
    expect(lines[0].text).toBe('[orch] lvl=info evt=tick "first second third"');
    expect(lines[0].text).not.toContain("\n");
  });

  it("renders an empty or whitespace-only value as empty quotes", () => {
    const { lines, base } = recorder();
    const log = createTaggedLogger(base, "orch");
    log.info({ evt: "tick", note: "" });
    log.info({ evt: "tick", note: "   " });
    expect(lines[0].text).toContain('note=""');
    expect(lines[1].text).toContain('note=""');
  });

  it("renders null and undefined custom fields as bare empties", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({ evt: "tick", a: null, b: undefined });
    expect(lines[0].text).toBe("[orch] lvl=info evt=tick a= b=");
  });

  it("leaves a simple value unquoted", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").info({ evt: "tick", count: 12, ok: true });
    expect(lines[0].text).toContain("count=12");
    expect(lines[0].text).toContain("ok=true");
  });
});

describe("infoDedup", () => {
  it("emits the first time and suppresses a repeat inside the window", () => {
    const { lines, base } = recorder();
    const log = createTaggedLogger(base, "orch");
    log.infoDedup({ evt: "idle-coordinator", job: "j1" }, "still idle");
    log.infoDedup({ evt: "idle-coordinator", job: "j1" }, "still idle");
    expect(lines).toHaveLength(1);
  });

  it("re-emits once the window has passed", () => {
    vi.useFakeTimers();
    try {
      const { lines, base } = recorder();
      const log = createTaggedLogger(base, "orch");
      log.infoDedup({ evt: "idle-coordinator", job: "j1" }, "still idle", 1000);
      vi.advanceTimersByTime(1001);
      log.infoDedup({ evt: "idle-coordinator", job: "j1" }, "still idle", 1000);
      expect(lines).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-emits when the discriminator changes, so a transition is never swallowed", () => {
    // This is why sig exists: 4 pending -> 3 pending is news even inside the
    // window, and suppressing it would hide the coordinator making progress.
    const { lines, base } = recorder();
    const log = createTaggedLogger(base, "orch");
    log.infoDedup({ evt: "idle-coordinator", job: "j1", sig: "4" });
    log.infoDedup({ evt: "idle-coordinator", job: "j1", sig: "3" });
    expect(lines).toHaveLength(2);
  });

  it("keys on the job as well as the event", () => {
    const { lines, base } = recorder();
    const log = createTaggedLogger(base, "orch");
    log.infoDedup({ evt: "idle-coordinator", job: "j1" });
    log.infoDedup({ evt: "idle-coordinator", job: "j2" });
    expect(lines).toHaveLength(2);
  });

  it("never emits sig, which is a dedup discriminator and not a field", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").infoDedup({ evt: "idle-coordinator", sig: "4", n: 4 });
    expect(lines[0].text).not.toContain("sig=");
    expect(lines[0].text).toContain("n=4");
  });

  it("gives each logger instance its own dedup memory", () => {
    const { lines, base } = recorder();
    createTaggedLogger(base, "orch").infoDedup({ evt: "tick" });
    createTaggedLogger(base, "orch").infoDedup({ evt: "tick" });
    expect(lines).toHaveLength(2);
  });
});

describe("the global sink", () => {
  it("routes through the registered logger once it is set", () => {
    const { lines, base } = recorder();
    setGlobalPluginLogger(base);
    getTaggedLogger("orch").info({ evt: "tick" });
    expect(lines[0].text).toBe("[orch] lvl=info evt=tick");
  });

  it("deduplicates a caller that asks for its logger at each event", () => {
    const { lines, base } = recorder();
    setGlobalPluginLogger(base);
    getTaggedLogger("uploads").infoDedup({ evt: "full", sig: "agent-a" });
    getTaggedLogger("uploads").infoDedup({ evt: "full", sig: "agent-a" });
    getTaggedLogger("uploads").infoDedup({ evt: "full", sig: "agent-b" });
    expect(lines.map((line) => line.text)).toEqual(["[uploads] lvl=info evt=full", "[uploads] lvl=info evt=full"]);
  });

  it("starts afresh when the sink changes", () => {
    const first = recorder();
    setGlobalPluginLogger(first.base);
    getTaggedLogger("uploads-sink").infoDedup({ evt: "full" });
    const second = recorder();
    setGlobalPluginLogger(second.base);
    getTaggedLogger("uploads-sink").infoDedup({ evt: "full" });
    expect(first.lines).toHaveLength(1);
    expect(second.lines).toHaveLength(1);
  });

  it("falls back to the console before anything registers", () => {
    // Early-boot paths and tests reach getTaggedLogger with no sink; losing the
    // line entirely would be worse than printing it.
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // A fresh module instance is the only honest way to see the unset state,
      // since the sink is a process-wide singleton by design.
      setGlobalPluginLogger(null as never);
      getTaggedLogger("orch").warn({ evt: "no-sink" });
      expect(spy).toHaveBeenCalledWith("[orch] lvl=warn evt=no-sink");
    } finally {
      spy.mockRestore();
    }
  });
});
