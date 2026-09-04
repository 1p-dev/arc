import { describe, expect, it, vi } from "vitest";
import {
  listRecipeActions,
  normalizeControlRecipe,
  renderControlRequest,
  renderControlTemplate,
  runPhoneLineControl,
  type PhoneLineControlRecipe,
} from "./control.js";

/** The Vapi recipe from the phone-lines skill, as an agent would store it. */
const vapiRecipe: PhoneLineControlRecipe = {
  url: "{{controlUrl}}",
  actions: {
    say: { type: "say", content: "{{message}}", endCallAfterSpoken: false },
    "add-message": {
      type: "add-message",
      message: { role: "{{role}}", content: "{{message}}" },
      triggerResponseEnabled: true,
    },
    end: { type: "end-call" },
  },
};

describe("normalizeControlRecipe", () => {
  it("accepts a recipe of url, optional string headers and known actions", () => {
    expect(normalizeControlRecipe({ ...vapiRecipe, headers: { "x-token": "abc" } })).toEqual({
      ...vapiRecipe,
      headers: { "x-token": "abc" },
    });
    expect(listRecipeActions(vapiRecipe)).toEqual(["say", "add-message", "end"]);
  });

  it("refuses a recipe without a url, with a non-string header, or with an unknown action", () => {
    expect(normalizeControlRecipe({ actions: vapiRecipe.actions })).toBeUndefined();
    expect(normalizeControlRecipe({ ...vapiRecipe, headers: { count: 1 } })).toBeUndefined();
    expect(normalizeControlRecipe({ ...vapiRecipe, actions: { ...vapiRecipe.actions, mute: {} } })).toBeUndefined();
    expect(normalizeControlRecipe("not a recipe")).toBeUndefined();
    expect(listRecipeActions(undefined)).toEqual([]);
  });
});

describe("renderControlTemplate", () => {
  it("fills known placeholders anywhere in a template and leaves unknown ones as written", () => {
    expect(
      renderControlTemplate(
        { a: "{{message}}", b: ["{{callId}}", { c: "{{ role }}" }], d: 3, e: "{{providerThing}}" },
        { callId: "call-1", message: "Hello", role: "system" },
      ),
    ).toEqual({ a: "Hello", b: ["call-1", { c: "system" }], d: 3, e: "{{providerThing}}" });
  });
});

describe("renderControlRequest", () => {
  const vars = {
    callId: "call-1",
    controlUrl: "https://aws-us-west-2-production1-phone-call-websocket.vapi.ai/call-1/control",
  };

  it("renders say and add-message with the message, at the call's control URL", () => {
    const say = renderControlRequest(vapiRecipe, "say", { ...vars, message: "One moment please." });
    expect(say).toEqual({
      ok: true,
      request: {
        url: vars.controlUrl,
        headers: {},
        body: { type: "say", content: "One moment please.", endCallAfterSpoken: false },
      },
    });
    const add = renderControlRequest(vapiRecipe, "add-message", {
      ...vars,
      message: "The operator says: ring back at five.",
      role: "system",
    });
    expect(add.ok && add.request.body).toEqual({
      type: "add-message",
      message: { role: "system", content: "The operator says: ring back at five." },
      triggerResponseEnabled: true,
    });
  });

  it("renders end without a message and fills the headers too", () => {
    const end = renderControlRequest({ ...vapiRecipe, headers: { "x-call": "{{callId}}" } }, "end", vars);
    expect(end).toEqual({
      ok: true,
      request: { url: vars.controlUrl, headers: { "x-call": "call-1" }, body: { type: "end-call" } },
    });
  });

  it("refuses say without a message, an action the recipe lacks, and a URL it cannot complete", () => {
    expect(renderControlRequest(vapiRecipe, "say", vars)).toEqual({ ok: false, error: '"say" needs a message.' });
    expect(
      renderControlRequest({ url: vapiRecipe.url, actions: { end: {} } }, "say", { ...vars, message: "x" }),
    ).toEqual({
      ok: false,
      error: 'The line\'s control recipe has no "say" action.',
    });
    const noControlUrl = renderControlRequest(vapiRecipe, "end", { callId: "call-1" });
    expect(noControlUrl.ok).toBe(false);
    expect(!noControlUrl.ok && noControlUrl.error).toContain("did not report a control URL");
  });
});

describe("runPhoneLineControl", () => {
  const vars = { callId: "call-1", controlUrl: "https://control.example.test/call-1/control", message: "Hello" };

  it("posts the rendered body as JSON with the recipe headers and reports the provider's answer", async () => {
    const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
    const outcome = await runPhoneLineControl({
      recipe: { ...vapiRecipe, headers: { "x-token": "t" } },
      action: "say",
      vars,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(outcome).toEqual({ ok: true, status: 200, response: "ok" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(vars.controlUrl);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json", "x-token": "t" });
    expect(JSON.parse(init.body as string)).toEqual({ type: "say", content: "Hello", endCallAfterSpoken: false });
  });

  it("reports a refusal with the status, a transport failure with its message, and a timeout as one", async () => {
    const refused = await runPhoneLineControl({
      recipe: vapiRecipe,
      action: "end",
      vars,
      fetchImpl: (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch,
    });
    expect(refused).toEqual({ ok: false, error: 'The provider answered 404 to "end".', status: 404, response: "nope" });

    const failed = await runPhoneLineControl({
      recipe: vapiRecipe,
      action: "end",
      vars,
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(failed).toEqual({ ok: false, error: 'Posting "end" to the provider failed: ECONNREFUSED' });

    const timedOut = await runPhoneLineControl({
      recipe: vapiRecipe,
      action: "end",
      vars,
      timeoutMs: 20,
      fetchImpl: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as unknown as typeof fetch,
    });
    expect(timedOut).toEqual({ ok: false, error: 'The provider did not answer "end" within 20 ms.' });
  });

  it("never posts when the request cannot be rendered", async () => {
    const fetchImpl = vi.fn();
    const outcome = await runPhoneLineControl({
      recipe: vapiRecipe,
      action: "say",
      vars: { callId: "call-1" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(outcome.ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("say-and-end: the exit's terminator", () => {
  const recipe = {
    url: "{{controlUrl}}",
    actions: {
      end: { type: "end-call" },
      "say-and-end": { type: "say", content: "{{message}}", endCallAfterSpoken: true },
    },
  };
  const vars = { callId: "c1", controlUrl: "https://c/c1/control" };

  it("renders the provider's say-with-end from the recipe, and needs a message like say", () => {
    expect(renderControlRequest(recipe, "say-and-end", { ...vars, message: "Goodbye." })).toEqual({
      ok: true,
      request: {
        url: "https://c/c1/control",
        headers: {},
        body: { type: "say", content: "Goodbye.", endCallAfterSpoken: true },
      },
    });
    expect(renderControlRequest(recipe, "say-and-end", vars)).toEqual({
      ok: false,
      error: '"say-and-end" needs a message.',
    });
    expect(listRecipeActions(recipe)).toEqual(["end", "say-and-end"]);
  });
});
