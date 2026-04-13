import { describe, expect, it } from "vitest";
import { enforceDmarc } from "../src/security/header-auth.js";

describe("enforceDmarc", () => {
  const pass = { spf: "pass", dkim: "pass", dmarc: "pass" } as const;
  const fail = { spf: "pass", dkim: "pass", dmarc: "fail" } as const;
  const quarantine = { spf: "pass", dkim: "pass", dmarc: "quarantine" } as const;
  const none = { spf: "none", dkim: "none", dmarc: "none" } as const;

  it('requirement "none" accepts everything', () => {
    expect(enforceDmarc(pass, "none").outcome).toBe("accept");
    expect(enforceDmarc(fail, "none").outcome).toBe("accept");
    expect(enforceDmarc(none, "none").outcome).toBe("accept");
  });

  it('requirement "pass" rejects everything else', () => {
    expect(enforceDmarc(pass, "pass").outcome).toBe("accept");
    expect(enforceDmarc(fail, "pass").outcome).toBe("reject");
    expect(enforceDmarc(quarantine, "pass").outcome).toBe("reject");
    expect(enforceDmarc(none, "pass").outcome).toBe("reject");
  });

  it('requirement "quarantine" accepts pass+quarantine', () => {
    expect(enforceDmarc(pass, "quarantine").outcome).toBe("accept");
    expect(enforceDmarc(quarantine, "quarantine").outcome).toBe("accept");
    expect(enforceDmarc(fail, "quarantine").outcome).toBe("reject");
  });

  it('requirement "reject" accepts everything except fail', () => {
    expect(enforceDmarc(pass, "reject").outcome).toBe("accept");
    expect(enforceDmarc(quarantine, "reject").outcome).toBe("accept");
    expect(enforceDmarc({ ...pass, dmarc: "reject" }, "reject").outcome).toBe("accept");
    expect(enforceDmarc(fail, "reject").outcome).toBe("reject");
  });
});
