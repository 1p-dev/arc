/**
 * A failed run that carries an email's or a webhook's text: the healing subagent's prompt holds the run's inputs,
 * output and recent events, which hold that text, so that part is fenced as untrusted. Any other run is unchanged.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  events: [] as Array<Record<string, unknown>>,
  requests: [] as Array<{ message: string }>,
}));

vi.mock("../store/runs.js", () => ({
  getRun: (id: string) => ({ id, flowName: "inbox-triage", status: "failed", ...store.run }),
  listEvents: (query: { kinds?: string[] } = {}) =>
    query.kinds ? store.events.filter((event) => query.kinds?.includes(String(event.kind))) : store.events,
  appendRuntimeEvent: () => ({ id: "event-1" }),
  newId: () => "id-1",
}));
vi.mock("../builds/registry.js", () => ({ getFlowBuild: () => null }));
vi.mock("./local-bridge.js", () => ({ takeCallerInputRefusal: () => undefined }));
vi.mock("../../player-one-db/orchestration-store.js", () => ({
  getOrchestrationDb: () => {
    throw new Error("no store in this test");
  },
}));
vi.mock("./healing-host.js", () => ({
  getFlowRuntimeHealingFallbackBackend: () => undefined,
  getFlowRuntimeHealingHost: () => ({
    createSubagentBackend: () => ({
      kind: "plugin-runtime",
      run: async (request: { message: string }) => {
        store.requests.push(request);
        return { runId: "healing-run-1" };
      },
      waitForRun: () => new Promise(() => {}),
      getSessionMessages: async () => ({ messages: [] }),
      close: async () => {},
    }),
    notifyOperator: async () => {},
    warn: () => {},
  }),
}));

const { requestFlowRunHealing } = await import("./healing.js");

const BODY = "Quarterly report attached";

afterEach(() => {
  store.run = {};
  store.events = [];
  store.requests.length = 0;
});

let runNumber = 0;

/** One healing request per run is all a run gets, so each case is its own run. */
async function healingPrompt(): Promise<string> {
  runNumber += 1;
  await requestFlowRunHealing({ runId: `run-${runNumber}`, reason: "artifact_failed", error: "exit 1" });
  expect(store.requests).toHaveLength(1);
  return store.requests[0].message;
}

describe("the healing prompt for a failed run", () => {
  it("fences the run and its events when the run carries email", async () => {
    store.run = { inputs: { payload: { channel: "email", text: BODY } } };
    store.events = [{ ts: 1, kind: "step_completed", payload: { text: BODY }, triggeredBy: "runtime" }];
    const prompt = await healingPrompt();
    expect(prompt.match(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/g)).toHaveLength(3);
    const failureStart = prompt.indexOf("Failure:\n");
    expect(prompt.slice(failureStart, failureStart + 80)).toContain("<<<EXTERNAL_UNTRUSTED_CONTENT");
    expect(prompt).toContain("Source: Email");
    const runStart = prompt.indexOf("Run:\n");
    expect(prompt.slice(runStart, runStart + 80)).toContain("<<<EXTERNAL_UNTRUSTED_CONTENT");
    const eventsStart = prompt.indexOf("Recent events:\n");
    expect(prompt.slice(eventsStart, eventsStart + 80)).toContain("<<<EXTERNAL_UNTRUSTED_CONTENT");
  });

  it("fences it when the run was woken by an email after it started", async () => {
    store.run = { inputs: { step: "wait-for-reply" } };
    store.events = [{ ts: 1, kind: "email_content_ingested", payload: { source: "resume" }, triggeredBy: "runtime" }];
    expect(await healingPrompt()).toContain("Source: Email");
  });

  it.each<[string, Record<string, unknown>, Array<Record<string, unknown>>]>([
    ["a webhook started it", { trigger: { kind: "webhook" }, payload: { webhook: { bodyRaw: BODY } } }, []],
    ["a webhook woke it", { step: "wait-for-payment" }, [{ ts: 1, kind: "webhook_content_ingested", payload: {} }]],
  ])("fences all three as a webhook's when %s", async (_name, inputs, events) => {
    store.run = { inputs };
    store.events = events;
    const prompt = await healingPrompt();
    expect(prompt.match(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/g)).toHaveLength(3);
    expect(prompt.match(/^Source: Webhook$/gm)).toHaveLength(3);
    // What it asks of the healing agent stands outside.
    expect(prompt.indexOf("Return a concise recommendation")).toBeLessThan(prompt.indexOf("<<<EXTERNAL_UNTRUSTED"));
  });

  it("leaves a run that carries neither unfenced", async () => {
    store.run = { inputs: { payload: { channel: "telegram", text: BODY } } };
    store.events = [{ ts: 1, kind: "step_completed", payload: { text: BODY }, triggeredBy: "runtime" }];
    const prompt = await healingPrompt();
    expect(prompt).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
    expect(prompt).toContain(`"text": "${BODY}"`);
  });
});
