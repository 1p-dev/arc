import { describe, expect, it } from "vitest";
import { enforceDmarc } from "../src/security/header-auth.js";

describe("enforceDmarc", () => {
  const pass = { spf: "pass", dkim: "pass", dmarc: "pass" } as const;
  const fail = { spf: "pass", dkim: "pass", dmarc: "fail" } as const;
  const quarantine = { spf: "pass", dkim: "pass", dmarc: "quarantine" } as const;
  const rejectPolicy = { spf: "pass", dkim: "pass", dmarc: "reject" } as const;
  const none = { spf: "none", dkim: "none", dmarc: "none" } as const;

  it('"off" accepts everything', () => {
    expect(enforceDmarc(pass, "off").outcome).toBe("accept");
    expect(enforceDmarc(fail, "off").outcome).toBe("accept");
    expect(enforceDmarc(quarantine, "off").outcome).toBe("accept");
    expect(enforceDmarc(rejectPolicy, "off").outcome).toBe("accept");
    expect(enforceDmarc(none, "off").outcome).toBe("accept");
  });

  it('"not-fail" (default) accepts everything except explicit fail', () => {
    expect(enforceDmarc(pass, "not-fail").outcome).toBe("accept");
    expect(enforceDmarc(quarantine, "not-fail").outcome).toBe("accept");
    expect(enforceDmarc(rejectPolicy, "not-fail").outcome).toBe("accept");
    expect(enforceDmarc(none, "not-fail").outcome).toBe("accept");
    expect(enforceDmarc(fail, "not-fail").outcome).toBe("reject");
  });

  it('"quarantine" accepts pass and quarantine only', () => {
    expect(enforceDmarc(pass, "quarantine").outcome).toBe("accept");
    expect(enforceDmarc(quarantine, "quarantine").outcome).toBe("accept");
    expect(enforceDmarc(fail, "quarantine").outcome).toBe("reject");
    expect(enforceDmarc(rejectPolicy, "quarantine").outcome).toBe("reject");
    expect(enforceDmarc(none, "quarantine").outcome).toBe("reject");
  });

  it('"strict" accepts pass only', () => {
    expect(enforceDmarc(pass, "strict").outcome).toBe("accept");
    expect(enforceDmarc(fail, "strict").outcome).toBe("reject");
    expect(enforceDmarc(quarantine, "strict").outcome).toBe("reject");
    expect(enforceDmarc(rejectPolicy, "strict").outcome).toBe("reject");
    expect(enforceDmarc(none, "strict").outcome).toBe("reject");
  });

  it("reject reason carries the status and requirement", () => {
    const r = enforceDmarc(fail, "not-fail");
    expect(r.outcome).toBe("reject");
    if (r.outcome === "reject") {
      expect(r.reason).toContain("fail");
      expect(r.reason).toContain("not-fail");
    }
  });
});
