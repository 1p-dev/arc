// The filter options added beside the original block, and the order they fire
// in. The ordering cases are the ones that matter: "first reject wins" is what
// an operator reasons about when two rules could both fire, and the stage tag
// is what they grep for afterwards.

import { describe, expect, it } from "vitest";
import { evaluateFilters, RateLimiter, runFilters } from "../src/inbound/filtering.js";
import type { EmailFilterConfig, FilterStage, NormalisedInboundEmail } from "../src/types.js";

function baseMsg(overrides: Partial<NormalisedInboundEmail> = {}): NormalisedInboundEmail {
  return {
    messageId: "test@h",
    threadRoot: "test@h",
    inReplyTo: null,
    references: [],
    from: { address: "alice@customer.com", name: "Alice" },
    to: [{ address: "support@example.com", name: null }],
    cc: [],
    subject: "Hello",
    date: new Date(),
    bodyText: "Just a regular note.",
    bodyHtml: null,
    strippedBodyText: "Just a regular note.",
    attachments: [],
    headers: {},
    authResults: { spf: "pass", dkim: "pass", dmarc: "pass" },
    raw: { source: "imap", accountId: "support" },
    ...overrides,
  };
}

function baseFilters(overrides: Partial<EmailFilterConfig> = {}): EmailFilterConfig {
  return {
    requireDmarc: "off",
    rejectAutoSubmitted: true,
    rejectListUnsubscribe: false,
    allowFrom: [],
    blockSubject: [],
    blockBody: [],
    attachment: { maxSizeMb: 25, blockExt: [".exe"] },
    rateLimit: {},
    ...overrides,
  };
}

function run(msg: NormalisedInboundEmail, filters: EmailFilterConfig) {
  return runFilters(msg, filters, new RateLimiter(undefined, undefined));
}

function expectReject(msg: NormalisedInboundEmail, filters: EmailFilterConfig, stage: FilterStage) {
  const result = run(msg, filters);
  expect(result.outcome).toBe("reject");
  if (result.outcome === "reject") {
    expect(result.stage).toBe(stage);
  }
  return result;
}

describe("every added option is off unless the operator sets it", () => {
  it("accepts a message that would trip every added option when none are configured", () => {
    const msg = baseMsg({
      from: { address: "no-reply@newsletter.example", name: null },
      subject: "",
      bodyText: "x".repeat(200_000),
      headers: { precedence: "bulk", "list-id": "<news.example>" },
      authResults: { spf: "fail", dkim: "fail", dmarc: "fail" },
    });
    // rejectAutoSubmitted defaults on and has always caught Precedence, so it
    // is switched off here to isolate the added options.
    expect(run(msg, baseFilters({ rejectAutoSubmitted: false })).outcome).toBe("accept");
  });
});

describe("blockFrom", () => {
  it("rejects an exact address, a whole domain and a glob", () => {
    expectReject(baseMsg(), baseFilters({ blockFrom: ["alice@customer.com"] }), "blocked-sender");
    expectReject(baseMsg(), baseFilters({ blockFrom: ["@customer.com"] }), "blocked-sender");
    expectReject(baseMsg(), baseFilters({ blockFrom: ["*@customer.com"] }), "blocked-sender");
  });

  it("leaves an unlisted sender alone", () => {
    expect(run(baseMsg(), baseFilters({ blockFrom: ["@spam.example"] })).outcome).toBe("accept");
  });

  it("blocks a second address hiding in the raw From or Sender header, not just the parsed From", () => {
    // The same canonical sender set allowFrom gates on: every address the
    // From and Sender headers carry, so a multi-address From cannot smuggle a
    // blocked party past the gate.
    expectReject(
      baseMsg({ headers: { from: "Alice <alice@customer.com>, banned@spam.example" } }),
      baseFilters({ blockFrom: ["banned@spam.example"] }),
      "blocked-sender",
    );
    expectReject(
      baseMsg({ headers: { sender: "banned@spam.example" } }),
      baseFilters({ blockFrom: ["@spam.example"] }),
      "blocked-sender",
    );
  });

  it("rejects a blocked sender that is also allowlisted: first reject wins after allowFrom", () => {
    expectReject(
      baseMsg(),
      baseFilters({ allowFrom: ["@customer.com"], blockFrom: ["alice@customer.com"] }),
      "blocked-sender",
    );
  });

  it("rejects at the sender stage first when the sender is neither allowed nor blocked", () => {
    expectReject(
      baseMsg({ from: { address: "stranger@elsewhere.example", name: null } }),
      baseFilters({ allowFrom: ["@customer.com"], blockFrom: ["@spam.example"] }),
      "sender",
    );
  });
});

describe("Reply-To: banned by blockFrom, not gated by allowFrom", () => {
  it("blocks a party sitting in Reply-To behind a clean From", () => {
    expectReject(
      baseMsg({ headers: { "reply-to": "Helpful <banned@spam.example>" } }),
      baseFilters({ blockFrom: ["banned@spam.example"] }),
      "blocked-sender",
    );
    expectReject(
      baseMsg({ headers: { "reply-to": "banned@spam.example" } }),
      baseFilters({ blockFrom: ["@spam.example"] }),
      "blocked-sender",
    );
  });

  it("admits an allowlisted sender whose Reply-To points at a helpdesk elsewhere", () => {
    // allowFrom reads From and Sender only. Ordinary mail from a person the
    // operator allowlisted routinely replies via a helpdesk or a ticketing
    // address, and gating admission on that turns away correspondence the
    // operator asked for.
    for (const replyTo of ["desk@customer.com", "tickets@helpdesk.example", "noreply@zendesk.example"]) {
      expect(
        run(baseMsg({ headers: { "reply-to": replyTo } }), baseFilters({ allowFrom: ["@customer.com"] })).outcome,
      ).toBe("accept");
    }
  });

  it("still refuses an off-allowlist address on From or Sender", () => {
    // Only Reply-To moved; the multi-address forgery gate is untouched.
    expectReject(
      baseMsg({ headers: { from: "Alice <alice@customer.com>, eve@elsewhere.example" } }),
      baseFilters({ allowFrom: ["@customer.com"] }),
      "sender",
    );
    expectReject(
      baseMsg({ headers: { sender: "eve@elsewhere.example" } }),
      baseFilters({ allowFrom: ["@customer.com"] }),
      "sender",
    );
  });

  it("blocks a banned Reply-To even on a mail the allowlist admits", () => {
    // The two gates disagreeing about Reply-To is the point: admission is
    // generous, banning is not.
    expectReject(
      baseMsg({ headers: { "reply-to": "banned@spam.example" } }),
      baseFilters({ allowFrom: ["@customer.com"], blockFrom: ["banned@spam.example"] }),
      "blocked-sender",
    );
  });

  it("leaves a Reply-To alone when neither gate is configured", () => {
    expect(run(baseMsg({ headers: { "reply-to": "anyone@anywhere.example" } }), baseFilters()).outcome).toBe("accept");
  });
});

describe("allowFrom accepts a bare @domain entry", () => {
  it("admits the domain and refuses another", () => {
    expect(run(baseMsg(), baseFilters({ allowFrom: ["@customer.com"] })).outcome).toBe("accept");
    expectReject(
      baseMsg({ from: { address: "eve@elsewhere.example", name: null } }),
      baseFilters({ allowFrom: ["@customer.com"] }),
      "sender",
    );
  });
});

describe("requireSpf and requireDkim", () => {
  const cases: Array<[Partial<EmailFilterConfig>, NormalisedInboundEmail["authResults"], "accept" | FilterStage]> = [
    [{ requireSpf: "not-fail" }, { spf: "fail", dkim: "pass", dmarc: "pass" }, "spf"],
    [{ requireSpf: "not-fail" }, { spf: "softfail", dkim: "pass", dmarc: "pass" }, "spf"],
    [{ requireSpf: "not-fail" }, { spf: "none", dkim: "pass", dmarc: "pass" }, "accept"],
    [{ requireSpf: "not-fail" }, { spf: "neutral", dkim: "pass", dmarc: "pass" }, "accept"],
    [{ requireSpf: "strict" }, { spf: "none", dkim: "pass", dmarc: "pass" }, "spf"],
    [{ requireSpf: "strict" }, { spf: "pass", dkim: "pass", dmarc: "pass" }, "accept"],
    [{ requireSpf: "off" }, { spf: "fail", dkim: "pass", dmarc: "pass" }, "accept"],
    [{ requireDkim: "not-fail" }, { spf: "pass", dkim: "fail", dmarc: "pass" }, "dkim"],
    [{ requireDkim: "not-fail" }, { spf: "pass", dkim: "none", dmarc: "pass" }, "accept"],
    [{ requireDkim: "strict" }, { spf: "pass", dkim: "none", dmarc: "pass" }, "dkim"],
    [{ requireDkim: "strict" }, { spf: "pass", dkim: "pass", dmarc: "pass" }, "accept"],
  ];

  for (const [overrides, authResults, expected] of cases) {
    const label = `${JSON.stringify(overrides)} with ${JSON.stringify(authResults)} -> ${expected}`;
    it(label, () => {
      const msg = baseMsg({ authResults });
      if (expected === "accept") {
        expect(run(msg, baseFilters(overrides)).outcome).toBe("accept");
      } else {
        expectReject(msg, baseFilters(overrides), expected);
      }
    });
  }

  it("rejects at dmarc before spf when both would fire", () => {
    expectReject(
      baseMsg({ authResults: { spf: "fail", dkim: "fail", dmarc: "fail" } }),
      baseFilters({ requireDmarc: "not-fail", requireSpf: "not-fail", requireDkim: "not-fail" }),
      "dmarc",
    );
  });

  it("rejects at spf before dkim when both would fire", () => {
    expectReject(
      baseMsg({ authResults: { spf: "fail", dkim: "fail", dmarc: "pass" } }),
      baseFilters({ requireSpf: "not-fail", requireDkim: "not-fail" }),
      "spf",
    );
  });
});

describe("rejectNoReply", () => {
  for (const local of ["no-reply", "noreply", "do-not-reply", "donotreply"]) {
    it(`rejects ${local}@`, () => {
      expectReject(
        baseMsg({ from: { address: `${local}@shop.example`, name: null } }),
        baseFilters({ rejectNoReply: true }),
        "noreply",
      );
    });
  }

  it("leaves an ordinary sender alone, and a local part that merely contains the word", () => {
    expect(run(baseMsg(), baseFilters({ rejectNoReply: true })).outcome).toBe("accept");
    expect(
      run(
        baseMsg({ from: { address: "noreplybutactually@shop.example", name: null } }),
        baseFilters({ rejectNoReply: true }),
      ).outcome,
    ).toBe("accept");
  });
});

describe("rejectBulk", () => {
  it("rejects Precedence bulk, junk and list", () => {
    for (const precedence of ["bulk", "junk", "list"]) {
      expectReject(
        baseMsg({ headers: { precedence } }),
        baseFilters({ rejectAutoSubmitted: false, rejectBulk: true }),
        "bulk",
      );
    }
  });

  it("rejects a List-Id header", () => {
    expectReject(
      baseMsg({ headers: { "list-id": "<announce.example.com>" } }),
      baseFilters({ rejectAutoSubmitted: false, rejectBulk: true }),
      "bulk",
    );
  });

  it("leaves a message with neither header alone", () => {
    expect(run(baseMsg(), baseFilters({ rejectBulk: true })).outcome).toBe("accept");
  });
});

describe("rejectListUnsubscribe reads both header shapes", () => {
  // mailparser folds every RFC 2369 header into one `list` object, so the
  // folded case below is what a real inbound actually looks like. The raw
  // case is a hand-built fixture or a relay that passes headers through.
  const foldedUnsubscribe = JSON.stringify({ unsubscribe: { mail: "leave@list.example" } });
  const foldedId = JSON.stringify({ id: { name: "Announce", id: "announce.example.com" } });

  it("rejects a raw List-Unsubscribe header", () => {
    expectReject(
      baseMsg({ headers: { "list-unsubscribe": "<mailto:leave@list.example>" } }),
      baseFilters({ rejectListUnsubscribe: true }),
      "list-unsubscribe",
    );
  });

  it("rejects the folded list object a real message carries", () => {
    expectReject(
      baseMsg({ headers: { list: foldedUnsubscribe } }),
      baseFilters({ rejectListUnsubscribe: true }),
      "list-unsubscribe",
    );
  });

  it("does not reject a folded list object that carries only a List-Id", () => {
    expect(run(baseMsg({ headers: { list: foldedId } }), baseFilters({ rejectListUnsubscribe: true })).outcome).toBe(
      "accept",
    );
  });

  it("rejects neither shape when the option is off", () => {
    const shapes: Record<string, string>[] = [
      { "list-unsubscribe": "<mailto:leave@list.example>" },
      { list: foldedUnsubscribe },
    ];
    for (const headers of shapes) {
      expect(run(baseMsg({ headers }), baseFilters()).outcome).toBe("accept");
    }
  });

  it("survives a list header that is not JSON", () => {
    expect(
      run(baseMsg({ headers: { list: "not json at all" } }), baseFilters({ rejectListUnsubscribe: true })).outcome,
    ).toBe("accept");
  });
});

describe("rejectBulk reads both List-Id shapes", () => {
  const foldedId = JSON.stringify({ id: { name: "Announce", id: "announce.example.com" } });

  it("rejects the raw header and the folded object, and only when the option is on", () => {
    expectReject(
      baseMsg({ headers: { "list-id": "<announce.example.com>" } }),
      baseFilters({ rejectAutoSubmitted: false, rejectBulk: true }),
      "bulk",
    );
    expectReject(
      baseMsg({ headers: { list: foldedId } }),
      baseFilters({ rejectAutoSubmitted: false, rejectBulk: true }),
      "bulk",
    );
    expect(run(baseMsg({ headers: { list: foldedId } }), baseFilters({ rejectAutoSubmitted: false })).outcome).toBe(
      "accept",
    );
  });
});

describe("requireSubject", () => {
  it("accepts a subject matching any one pattern", () => {
    expect(run(baseMsg({ subject: "[TICKET-9] door" }), baseFilters({ requireSubject: ["^\\[TICKET-"] })).outcome).toBe(
      "accept",
    );
    expect(
      run(baseMsg({ subject: "urgent" }), baseFilters({ requireSubject: ["^\\[TICKET-", "urgent"] })).outcome,
    ).toBe("accept");
  });

  it("rejects a subject matching none of them, and an empty subject", () => {
    expectReject(baseMsg({ subject: "hello" }), baseFilters({ requireSubject: ["^\\[TICKET-"] }), "subject-required");
    expectReject(baseMsg({ subject: "" }), baseFilters({ requireSubject: ["^\\[TICKET-"] }), "subject-required");
  });

  it("fires before blockSubject when both would reject", () => {
    expectReject(
      baseMsg({ subject: "spam offer" }),
      baseFilters({ requireSubject: ["^\\[TICKET-"], blockSubject: ["spam"] }),
      "subject-required",
    );
  });
});

describe("maxBodyKb", () => {
  it("rejects a body over the cap and accepts one under it", () => {
    const big = baseMsg({ bodyText: "x".repeat(3 * 1024) });
    expectReject(big, baseFilters({ maxBodyKb: 2 }), "body-size");
    expect(run(big, baseFilters({ maxBodyKb: 4 })).outcome).toBe("accept");
  });

  it("is off at zero", () => {
    expect(run(baseMsg({ bodyText: "x".repeat(50_000) }), baseFilters({ maxBodyKb: 0 })).outcome).toBe("accept");
  });

  it("fires after blockBody, so a blocked phrase is reported rather than the size", () => {
    expectReject(
      baseMsg({ bodyText: `viagra ${"x".repeat(3 * 1024)}` }),
      baseFilters({ blockBody: ["viagra"], maxBodyKb: 1 }),
      "body",
    );
  });
});

describe("evaluateFilters reports the whole gate", () => {
  it("reports every stage in gate order with accept, reject or off", () => {
    const evaluation = evaluateFilters(baseMsg(), baseFilters({ allowFrom: ["@customer.com"] }));
    expect(evaluation.outcome).toBe("accept");
    expect(evaluation.stages.map((entry) => entry.stage)).toEqual([
      "sender",
      "blocked-sender",
      "dmarc",
      "spf",
      "dkim",
      "autosubmitted",
      "noreply",
      "bulk",
      "list-unsubscribe",
      "subject-required",
      "subject",
      "body",
      "body-size",
      "attachment",
      "rate",
    ]);
    expect(evaluation.stages.find((entry) => entry.stage === "sender")?.outcome).toBe("accept");
    expect(evaluation.stages.find((entry) => entry.stage === "spf")?.outcome).toBe("off");
  });

  it("stops at the first reject and names the option that fired", () => {
    const evaluation = evaluateFilters(baseMsg(), baseFilters({ blockFrom: ["@customer.com"] }));
    expect(evaluation.outcome).toBe("reject");
    expect(evaluation.stage).toBe("blocked-sender");
    expect(evaluation.reason).toContain("blockFrom");
    const last = evaluation.stages.at(-1);
    expect(last?.option).toBe("blockFrom");
    expect(last?.outcome).toBe("reject");
    // Nothing after the reject is reported, because the live gate never ran it.
    expect(evaluation.stages.some((entry) => entry.stage === "subject")).toBe(false);
  });

  it("carries all three auth verdicts so the operator sees what the message presented", () => {
    const evaluation = evaluateFilters(
      baseMsg({ authResults: { spf: "softfail", dkim: "none", dmarc: "quarantine" } }),
      baseFilters(),
    );
    expect(evaluation.authResults).toEqual({ spf: "softfail", dkim: "none", dmarc: "quarantine" });
  });

  it("never counts against the rate limiter", () => {
    const filters = baseFilters({ rateLimit: { perSender: { count: 1, windowMs: 60_000 } } });
    const limiter = new RateLimiter(filters.rateLimit.perSender, undefined);
    // Ten dry runs, then the first real message still gets through.
    for (let i = 0; i < 10; i++) {
      expect(evaluateFilters(baseMsg(), filters).outcome).toBe("accept");
    }
    expect(runFilters(baseMsg(), filters, limiter).outcome).toBe("accept");
    expect(runFilters(baseMsg(), filters, limiter).outcome).toBe("reject");
  });
});
