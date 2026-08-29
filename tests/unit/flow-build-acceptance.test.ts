import { describe, expect, it } from "vitest";
import {
  buildAcceptanceAgentFixtureEnvironment,
  FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV,
  FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV,
  resolveAcceptanceAgentFixtures,
  resolveAcceptanceRuntimeFixtures,
  resolveAcceptanceSmokeCases,
  summariseAcceptanceResult,
} from "../../easyclaw/src/flowdown/builds/acceptance.js";

describe("Flowdown build acceptance cases", () => {
  it("derives the real start input from a webhook trigger fixture", () => {
    const declaration = {
      type: "event",
      eventType: "webhook.fired",
      name: "form-events",
      filter: { name: "form-events" },
    };
    const payload = {
      webhook: {
        name: "form-events",
        bodyParsed: { event_type: "form.submitted" },
      },
    };

    const [smokeCase] = resolveAcceptanceSmokeCases({
      triggerSubscriptions: [declaration],
      smokeRuns: [{ name: "submitted", trigger: { payload }, tape: [] }],
    });

    expect(smokeCase).toMatchObject({
      index: 0,
      name: "submitted",
      inputSource: "trigger-fixture",
      trigger: { payload },
      tape: [],
      agentFixturesRequired: true,
      input: {
        trigger: {
          id: "acceptance-smoke:1",
          type: "event",
          reason: "test_fire",
          declaration,
        },
        payload,
      },
    });
  });

  it("uses a trigger tape entry as the case start input and preserves the tape", () => {
    const declaration = {
      type: "event",
      eventType: "channel.message",
      channel: "email",
      filter: { accountId: "support" },
    };
    const triggerEntry = {
      for: "trigger:channel.message:email",
      payload: {
        message: {
          channel: "email",
          accountId: "support",
          senderId: "person@example.test", // pii-ok: reserved synthetic test domain.
          chatId: "person@example.test", // pii-ok: reserved synthetic test domain.
          messageType: "text",
          text: "Hello",
        },
        contactId: null,
      },
    };

    const [smokeCase] = resolveAcceptanceSmokeCases({
      triggerSubscriptions: [declaration],
      smokeRuns: [{ name: "inbound email", tape: [triggerEntry] }],
    });

    expect(smokeCase.inputSource).toBe("trigger-tape");
    expect(smokeCase.input).toEqual({
      trigger: {
        id: "acceptance-smoke:1",
        type: "event",
        reason: "test_fire",
        declaration,
      },
      payload: triggerEntry.payload,
    });
    expect(smokeCase.tape).toEqual([triggerEntry]);
  });

  it("selects the subscribed channel account represented by the fixture", () => {
    const support = {
      type: "event",
      eventType: "channel.message",
      channel: "email",
      filter: { accountId: "support" },
    };
    const personal = {
      type: "event",
      eventType: "channel.message",
      channel: "email",
      filter: { accountId: "personal" },
    };

    const [smokeCase] = resolveAcceptanceSmokeCases({
      triggerSubscriptions: [support, personal],
      smokeRuns: [{
        trigger: {
          payload: {
            message: {
              channel: "email",
              accountId: "personal",
              senderId: "person@example.test", // pii-ok: reserved synthetic test domain.
              chatId: "person@example.test", // pii-ok: reserved synthetic test domain.
              messageType: "text",
              text: "Hello",
            },
          },
        },
        tape: [],
      }],
    });

    expect(smokeCase.input).toMatchObject({
      trigger: { declaration: personal },
    });
  });

  it("rejects an impossible email message type in a natural-ingress fixture", () => {
    expect(() => resolveAcceptanceSmokeCases({
      triggerSubscriptions: [{
        type: "event",
        eventType: "channel.message",
        channel: "email",
        filter: { accountId: "support" },
      }],
      smokeRuns: [{
        trigger: {
          payload: {
            message: {
              channel: "email",
              accountId: "support",
              senderId: "person@example.test", // pii-ok: reserved synthetic test domain.
              chatId: "person@example.test", // pii-ok: reserved synthetic test domain.
              messageType: "email",
              text: "Hello",
            },
          },
        },
        tape: [],
      }],
    })).toThrow(/natural email ingress emits messageType "text"/i);
  });

  it("merges explicit mediator input with its trigger envelope", () => {
    const [smokeCase] = resolveAcceptanceSmokeCases({
      triggerSubscriptions: [{ type: "event", eventType: "webhook.fired", name: "orders" }],
      smokeRuns: [{
        input: { mediator: { recipient: "ops" } },
        trigger: { payload: { webhook: { name: "orders", bodyParsed: { id: "order-1" } } } },
        tape: [],
      }],
    });

    expect(smokeCase.inputSource).toBe("case-input");
    expect(smokeCase.input).toMatchObject({
      mediator: { recipient: "ops" },
      trigger: { declaration: { eventType: "webhook.fired", name: "orders" } },
      payload: { webhook: { name: "orders", bodyParsed: { id: "order-1" } } },
    });
  });

  it("keeps smokeRuns ordered and independent", () => {
    const cases = resolveAcceptanceSmokeCases({
      smokeRuns: [
        { name: "first", input: { branch: "a" }, tape: [{ reply: "yes" }] },
        { name: "second", input: { branch: "b" }, tape: [{ reply: "no" }] },
      ],
    });

    expect(cases.map((entry) => ({ name: entry.name, input: entry.input, tape: entry.tape }))).toEqual([
      { name: "first", input: { branch: "a" }, tape: [{ reply: "yes" }] },
      { name: "second", input: { branch: "b" }, tape: [{ reply: "no" }] },
    ]);
  });

  it("rejects subscribed trigger cases that have no usable input fixture", () => {
    expect(() => resolveAcceptanceSmokeCases({
      triggerSubscriptions: [{ type: "event", eventType: "channel.message", channel: "email" }],
      smokeRuns: [{ name: "empty", tape: [] }],
    })).toThrow(/trigger subscriptions but no input or trigger fixture/i);
  });

  it("rejects ambiguous or malformed case declarations", () => {
    expect(() => resolveAcceptanceSmokeCases({
      smokeRuns: [{ input: "not-an-object" }],
    })).toThrow(/\.input must be an object/i);
    expect(() => resolveAcceptanceSmokeCases({
      triggerSubscriptions: [{ type: "event", eventType: "webhook.fired", name: "orders" }],
      smokeRuns: [{
        trigger: { payload: { webhook: { name: "orders" } } },
        tape: [{ for: "trigger:webhook.fired:orders", payload: { webhook: { name: "orders" } } }],
      }],
    })).toThrow(/both trigger and a for:"trigger:/i);
  });

  it("keeps legacy smokeInput and empty smokeTape callers compatible", () => {
    expect(resolveAcceptanceSmokeCases({ smokeInput: { value: 42 } })).toEqual([{
      index: 0,
      name: "smoke-1",
      input: { value: 42 },
      inputSource: "legacy-smoke-input",
      trigger: null,
      tape: null,
    }]);
    expect(resolveAcceptanceSmokeCases({ smokeTape: [] })).toEqual([{
      index: 0,
      name: "smoke-1",
      input: {},
      inputSource: "empty",
      trigger: null,
      tape: [],
    }]);
  });

  it("normalises exact case-local agent fixtures", () => {
    const fixtures = resolveAcceptanceAgentFixtures([
      {
        for: "call_agent:conversation=router:step=route",
        payload: { kind: "urgent" },
      },
      { for: "ask_human:step=approve", reply: "yes" },
    ]);

    expect(fixtures).toEqual([{
      marker: "call_agent:conversation=router:step=route",
      payload: { kind: "urgent" },
    }]);
    expect(buildAcceptanceAgentFixtureEnvironment({ tape: [], required: true }))
      .toMatchObject({ [FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV]: "1" });
  });

  it("normalises exact case-local sub-flow fixtures into the runtime environment", () => {
    const tape = [{
      for: "ask_flow:flowName=quote-child:step=request-quote",
      payload: { ok: true, quoteId: "Q-1" },
    }];

    expect(resolveAcceptanceRuntimeFixtures(tape)).toEqual([{
      marker: "ask_flow:flowName=quote-child:step=request-quote",
      payload: { ok: true, quoteId: "Q-1" },
    }]);
    const env = buildAcceptanceAgentFixtureEnvironment({ tape, required: true });
    expect(JSON.parse(env[FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV])).toEqual([{
      marker: "ask_flow:flowName=quote-child:step=request-quote",
      payload: { ok: true, quoteId: "Q-1" },
    }]);
  });

  it("rejects malformed and duplicate agent fixtures", () => {
    expect(() => resolveAcceptanceAgentFixtures([
      { for: "call_agent:router:route", payload: { kind: "urgent" } },
    ])).toThrow(/invalid call_agent marker/i);
    expect(() => resolveAcceptanceAgentFixtures([
      { for: "call_agent:conversation=router:step=route", payload: { kind: "urgent" } },
      { for: "call_agent:conversation=router:step=route", payload: { kind: "ordinary" } },
    ])).toThrow(/duplicate agent fixture/i);
  });
});

describe("Flowdown build acceptance results", () => {
  it("rejects nested missing_input results", () => {
    expect(summariseAcceptanceResult([{
      kind: "result_saved",
      payload: { result: { data: { ok: false, code: "missing_input" } } },
    }], undefined)).toEqual({
      source: "event",
      ok: false,
      code: "missing_input",
      failureReason: "missing_input",
    });
  });

  it("does not let a later successful result hide an earlier failure", () => {
    const result = summariseAcceptanceResult([
      { kind: "result_saved", payload: { result: { ok: false, code: "blocked" } } },
      { kind: "result_saved", payload: { result: { ok: true, code: "sent" } } },
    ], undefined);

    expect(result.failureReason).toBe("blocked");
  });

  it("accepts a successful saved result and records compact evidence", () => {
    expect(summariseAcceptanceResult([{
      kind: "result_saved",
      payload: { result: { ok: true, code: "delivered", privatePayload: "not retained" } },
    }], undefined)).toEqual({
      source: "event",
      ok: true,
      code: "delivered",
      failureReason: null,
    });
  });

  it("accepts an explicitly handled result even when its code sounds negative", () => {
    expect(summariseAcceptanceResult([{
      kind: "result_saved",
      payload: { result: { ok: true, code: "invalid_input", reported: true } },
    }], undefined)).toEqual({
      source: "event",
      ok: true,
      code: "invalid_input",
      failureReason: null,
    });
  });

  it("retains failure-code classification for legacy results without ok", () => {
    expect(summariseAcceptanceResult([{
      kind: "result_saved",
      payload: { result: { code: "invalid_input" } },
    }], undefined)).toEqual({
      source: "event",
      ok: null,
      code: "invalid_input",
      failureReason: "invalid_input",
    });
  });
});
