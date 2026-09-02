export type AcceptanceInputSource =
  | "case-input"
  | "trigger-fixture"
  | "trigger-tape"
  | "legacy-smoke-input"
  | "empty";

export interface AcceptanceSmokeCase {
  index: number;
  name: string;
  input: Record<string, unknown>;
  inputSource: AcceptanceInputSource;
  trigger: Record<string, unknown> | null;
  tape: unknown[] | null;
  /** Exact successful business outcome required from this case. */
  expectedResultCode?: string | null;
  /** Modern smokeRuns must never reach a provider without an exact case-local fixture. */
  agentFixturesRequired?: true;
}

export interface AcceptanceRuntimeFixture {
  marker: string;
  payload: unknown;
}

export type AcceptanceAgentFixture = AcceptanceRuntimeFixture;

export const FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV = "FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_JSON";
export const FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV =
  "FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES";

const AGENT_FIXTURE_MARKER = /^call_agent:conversation=(.+?):step=(.+)$/u;
const ASK_FLOW_FIXTURE_MARKER = /^ask_flow:flowName=([^:]+)(?::step=(.+))?$/u;

export interface AcceptanceResultSummary {
  source: "event" | "snapshot" | "none";
  ok: boolean | null;
  code: string | null;
  failureReason: string | null;
}

export interface AcceptanceSmokeRunResult {
  status: "passed";
  runId: string;
  events: number;
  runtimeStatus: string;
  result: AcceptanceResultSummary;
}

export interface AcceptanceSmokeRunEvidence extends AcceptanceSmokeRunResult {
  caseIndex: number;
  caseName: string;
  inputSource: AcceptanceInputSource;
  expectedResultCode?: string | null;
}

export interface AcceptanceSmokeResult {
  status: "passed";
  /** Compatibility alias for the first acceptance run. */
  runId: string;
  /** Compatibility alias for the first acceptance run's event count. */
  events: number;
  runs: AcceptanceSmokeRunEvidence[];
}

interface EventLike {
  kind: string;
  payload?: unknown;
}

const FAILURE_RESULT_CODES = new Set([
  "blocked",
  "invalid_input",
  "malformed_trigger",
  "missing_input",
]);

export function resolveAcceptanceSmokeCases(
  params: Record<string, unknown>,
): AcceptanceSmokeCase[] {
  const subscriptions = resolveTriggerSubscriptions(params);
  const legacyInput = resolveLegacySmokeInput(params);
  const hasSmokeRuns = Array.isArray(params.smokeRuns);
  const hasSmokeTape = Array.isArray(params.smokeTape);

  if (hasSmokeRuns && hasSmokeTape) {
    throw new Error(
      "Flowdown build acceptance failed: pass either smokeRuns or smokeTape, not both.",
    );
  }

  if (hasSmokeRuns) {
    const runs = params.smokeRuns as unknown[];
    if (runs.length === 0) {
      throw new Error(
        "Flowdown build acceptance failed: smokeRuns must contain at least one case.",
      );
    }
    return runs.map((value, index) => {
      if (!isPlainObject(value)) {
        throw new Error(`Flowdown build acceptance failed: smokeRuns[${index}] must be an object.`);
      }
      if (Object.hasOwn(value, "tape") && !Array.isArray(value.tape)) {
        throw new Error(
          `Flowdown build acceptance failed: smokeRuns[${index}].tape must be an array.`,
        );
      }
      if (Object.hasOwn(value, "input") && !isPlainObject(value.input)) {
        throw new Error(
          `Flowdown build acceptance failed: smokeRuns[${index}].input must be an object.`,
        );
      }
      if (Object.hasOwn(value, "trigger") && !isPlainObject(value.trigger)) {
        throw new Error(
          `Flowdown build acceptance failed: smokeRuns[${index}].trigger must be an object.`,
        );
      }
      if (Object.hasOwn(value, "expectedResult") && !isPlainObject(value.expectedResult)) {
        throw new Error(
          `Flowdown build acceptance failed: smokeRuns[${index}].expectedResult must be an object.`,
        );
      }
      const tape = Array.isArray(value.tape) ? value.tape : [];
      const trigger = isPlainObject(value.trigger) ? value.trigger : null;
      const caseInput = isPlainObject(value.input) ? value.input : null;
      const expectedResult = isPlainObject(value.expectedResult) ? value.expectedResult : null;
      const expectedResultCode =
        typeof expectedResult?.code === "string" && expectedResult.code.trim()
          ? expectedResult.code.trim()
          : null;
      return buildSmokeCase({
        index,
        name:
          typeof value.name === "string" && value.name.trim()
            ? value.name.trim()
            : `smoke-${index + 1}`,
        caseInput,
        legacyInput,
        trigger,
        tape,
        subscriptions,
        expectedResultCode,
        agentFixturesRequired: true,
      });
    });
  }

  if (hasSmokeTape) {
    return [
      buildSmokeCase({
        index: 0,
        name: "smoke-1",
        caseInput: null,
        legacyInput,
        trigger: null,
        tape: params.smokeTape as unknown[],
        subscriptions,
        expectedResultCode: null,
        agentFixturesRequired: false,
      }),
    ];
  }

  if (legacyInput) {
    return [
      {
        index: 0,
        name: "smoke-1",
        input: legacyInput,
        inputSource: "legacy-smoke-input",
        trigger: null,
        tape: null,
      },
    ];
  }

  throw new Error(
    "Flowdown build acceptance failed: either smokeRuns, smokeTape, or legacy smokeInput is required.",
  );
}

/**
 * Read exact, structured agent replies from one smoke case's tape. Once a
 * modern smoke case reaches an agent call, the gateway uses only this set and
 * never falls through to a provider.
 */
export function resolveAcceptanceAgentFixtures(tape: unknown): AcceptanceAgentFixture[] {
  return resolveAcceptanceRuntimeFixtures(tape).filter((fixture) =>
    fixture.marker.startsWith("call_agent:"),
  );
}

/**
 * Read every provider/sub-flow fixture consumed by the runtime during one
 * modern acceptance case. Human and trigger tape entries stay on their real
 * runtime paths and are deliberately omitted here.
 */
export function resolveAcceptanceRuntimeFixtures(tape: unknown): AcceptanceRuntimeFixture[] {
  if (!Array.isArray(tape)) return [];
  const fixtures: AcceptanceRuntimeFixture[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < tape.length; index++) {
    const entry = tape[index];
    if (!isPlainObject(entry) || typeof entry.for !== "string") continue;
    const marker = entry.for.trim();
    const isAgentFixture = marker.startsWith("call_agent:");
    const isFlowFixture = marker.startsWith("ask_flow:");
    if (!isAgentFixture && !isFlowFixture) continue;
    const match = isAgentFixture
      ? marker.match(AGENT_FIXTURE_MARKER)
      : marker.match(ASK_FLOW_FIXTURE_MARKER);
    if (
      !match ||
      !match[1]?.trim() ||
      (isAgentFixture && !match[2]?.trim()) ||
      (isFlowFixture && match[2] !== undefined && !match[2].trim())
    ) {
      throw new Error(
        isAgentFixture
          ? `Flowdown build acceptance failed: smoke tape entry ${index + 1} has an invalid call_agent marker. Use call_agent:conversation=<id>:step=<step>.`
          : `Flowdown build acceptance failed: smoke tape entry ${index + 1} has an invalid ask_flow marker. Use ask_flow:flowName=<name> or ask_flow:flowName=<name>:step=<step>.`,
      );
    }
    if (!Object.hasOwn(entry, "payload")) {
      throw new Error(
        `Flowdown build acceptance failed: smoke tape entry ${index + 1} (${marker}) is missing payload.`,
      );
    }
    if (seen.has(marker)) {
      throw new Error(
        `Flowdown build acceptance failed: smoke tape contains duplicate agent fixture "${marker}". Give repeated calls distinct step names.`,
      );
    }
    seen.add(marker);
    fixtures.push({ marker, payload: entry.payload });
  }
  return fixtures;
}

export function buildAcceptanceAgentFixtureEnvironment(params: {
  tape: unknown;
  required: boolean;
}): Record<string, string> {
  return {
    [FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV]: JSON.stringify(
      resolveAcceptanceRuntimeFixtures(params.tape),
    ),
    [FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV]: params.required ? "1" : "0",
  };
}

export function summariseAcceptanceResult(
  events: EventLike[],
  snapshotOutput: unknown,
): AcceptanceResultSummary {
  const savedResults = events
    .filter((event) => event.kind === "result_saved")
    .map((event) => {
      const payload = isPlainObject(event.payload) ? event.payload : null;
      return payload && Object.hasOwn(payload, "result") ? payload.result : event.payload;
    });

  // A run normally saves one result, but do not let a later result hide an
  // earlier explicit failure. Acceptance should reject any semantic failure it
  // observed during the run.
  for (const raw of savedResults) {
    const summary = summariseResultValue(raw, "event");
    if (summary.failureReason) return summary;
  }
  if (savedResults.length > 0) {
    return summariseResultValue(savedResults.at(-1), "event");
  }
  return summariseResultValue(snapshotOutput, snapshotOutput === undefined ? "none" : "snapshot");
}

function summariseResultValue(
  raw: unknown,
  source: AcceptanceResultSummary["source"],
): AcceptanceResultSummary {
  const result = isPlainObject(raw) ? raw : null;
  const data = result && isPlainObject(result.data) ? result.data : null;
  const layers = [result, data].filter((value): value is Record<string, unknown> => value != null);
  const flags = layers
    .map((layer) => layer.ok)
    .filter((value): value is boolean => typeof value === "boolean");
  const ok = flags.includes(false) ? false : flags.includes(true) ? true : null;
  const codes = layers
    .map((layer) => (typeof layer.code === "string" ? layer.code.trim() : ""))
    .filter(Boolean);
  const failureCode =
    codes.find((candidate) => {
      const normalised = candidate.toLowerCase().replace(/[ -]+/g, "_");
      return FAILURE_RESULT_CODES.has(normalised) || /error|fail/.test(normalised);
    }) ?? null;
  // `ok` owns the business-success contract. Codes are domain vocabulary:
  // a flow may deliberately report a handled `invalid_input` branch as
  // `{ ok:true, code:"invalid_input" }`, and an acceptance case can require
  // that exact outcome. Keep the code heuristic only for legacy results that
  // omitted `ok`; it must never override an explicit success.
  const code = ok !== true && failureCode ? failureCode : (codes[0] ?? null);
  const failureReason =
    ok === false ? code || "ok:false" : ok !== true && failureCode ? code : null;

  return { source, ok, code, failureReason };
}

function buildSmokeCase(params: {
  index: number;
  name: string;
  caseInput: Record<string, unknown> | null;
  legacyInput: Record<string, unknown> | null;
  trigger: Record<string, unknown> | null;
  tape: unknown[];
  subscriptions: Record<string, unknown>[];
  expectedResultCode: string | null;
  agentFixturesRequired: boolean;
}): AcceptanceSmokeCase {
  const tapeTriggers = params.tape.filter(isTriggerTapeEntry);
  if (tapeTriggers.length > 1) {
    throw new Error(
      `Flowdown build acceptance failed: smokeRuns[${params.index}] contains multiple trigger fixtures. Split them into separate smokeRuns cases.`,
    );
  }

  const tapeTrigger = tapeTriggers[0] ?? null;
  if (params.trigger && tapeTrigger) {
    throw new Error(
      `Flowdown build acceptance failed: smokeRuns[${params.index}] has both trigger and a for:"trigger:..." tape entry. Keep one start fixture per case.`,
    );
  }
  const triggerFixture = params.trigger ?? (tapeTrigger ? { payload: tapeTrigger.payload } : null);
  const triggerMarker = tapeTrigger && typeof tapeTrigger.for === "string" ? tapeTrigger.for : null;
  const triggerInput = triggerFixture
    ? buildTriggerInput({
        index: params.index,
        fixture: triggerFixture,
        marker: triggerMarker,
        subscriptions: params.subscriptions,
      })
    : null;
  const input = {
    ...(triggerInput ?? {}),
    ...(params.legacyInput ?? {}),
    ...(params.caseInput ?? {}),
  };
  const inputSource: AcceptanceInputSource = params.caseInput
    ? "case-input"
    : params.legacyInput
      ? "legacy-smoke-input"
      : params.trigger
        ? "trigger-fixture"
        : tapeTrigger
          ? "trigger-tape"
          : "empty";

  if (params.subscriptions.length > 0 && inputSource === "empty") {
    throw new Error(
      `Flowdown build acceptance failed: smoke case "${params.name}" has trigger subscriptions but no input or trigger fixture. Add smokeRuns[].trigger, smokeRuns[].input, or a for:"trigger:..." tape entry.`,
    );
  }

  return {
    index: params.index,
    name: params.name,
    input,
    inputSource,
    trigger: params.trigger,
    tape: params.tape,
    ...(params.expectedResultCode ? { expectedResultCode: params.expectedResultCode } : {}),
    ...(params.agentFixturesRequired ? { agentFixturesRequired: true as const } : {}),
  };
}

function buildTriggerInput(params: {
  index: number;
  fixture: Record<string, unknown>;
  marker: string | null;
  subscriptions: Record<string, unknown>[];
}): Record<string, unknown> {
  validateNaturalChannelMessageFixture(params.index, params.fixture);
  const fixtureTrigger = isPlainObject(params.fixture.trigger) ? params.fixture.trigger : null;
  const embeddedDeclaration =
    fixtureTrigger && isPlainObject(fixtureTrigger.declaration) ? fixtureTrigger.declaration : null;
  const declaration =
    embeddedDeclaration ??
    matchTriggerSubscription(params.fixture, params.marker, params.subscriptions);
  if (!declaration) {
    throw new Error(
      `Flowdown build acceptance failed: smoke case ${params.index + 1} declares a trigger fixture but no matching triggerSubscriptions declaration exists.`,
    );
  }
  if (!Object.hasOwn(params.fixture, "payload")) {
    throw new Error(
      `Flowdown build acceptance failed: smoke case ${params.index + 1} trigger fixture is missing payload.`,
    );
  }

  return {
    ...params.fixture,
    trigger: {
      id:
        typeof fixtureTrigger?.id === "string"
          ? fixtureTrigger.id
          : `acceptance-smoke:${params.index + 1}`,
      type:
        typeof fixtureTrigger?.type === "string"
          ? fixtureTrigger.type
          : typeof declaration.type === "string"
            ? declaration.type
            : "event",
      reason: typeof fixtureTrigger?.reason === "string" ? fixtureTrigger.reason : "test_fire",
      declaration,
    },
    payload: params.fixture.payload,
  };
}

function validateNaturalChannelMessageFixture(
  index: number,
  fixture: Record<string, unknown>,
): void {
  const payload = isPlainObject(fixture.payload) ? fixture.payload : null;
  const message = payload && isPlainObject(payload.message) ? payload.message : null;
  if (
    message?.channel === "email" &&
    typeof message.messageType === "string" &&
    message.messageType !== "text"
  ) {
    throw new Error(
      `Flowdown build acceptance failed: smoke case ${index + 1} uses email messageType ` +
        `"${message.messageType}", but natural email ingress emits messageType "text". ` +
        "Acceptance fixtures must represent the admitted runtime event, not redefine the adapter contract.",
    );
  }
}

function matchTriggerSubscription(
  fixture: Record<string, unknown>,
  marker: string | null,
  subscriptions: Record<string, unknown>[],
): Record<string, unknown> | null {
  if (subscriptions.length === 0) return null;
  const markerParts = marker?.split(":") ?? [];
  const markerEventType = markerParts.length >= 2 ? markerParts[1] : null;
  const markerQualifier = markerParts.length >= 3 ? markerParts.slice(2).join(":") : null;
  const payload = isPlainObject(fixture.payload) ? fixture.payload : null;
  const message = payload && isPlainObject(payload.message) ? payload.message : null;
  const webhook = payload && isPlainObject(payload.webhook) ? payload.webhook : null;
  const inferredEventType =
    markerEventType ?? (message ? "channel.message" : webhook ? "webhook.fired" : null);
  const inferredQualifier =
    markerQualifier ??
    (typeof message?.channel === "string"
      ? message.channel
      : typeof webhook?.name === "string"
        ? webhook.name
        : null);
  let matches = inferredEventType
    ? subscriptions.filter((subscription) => subscription.eventType === inferredEventType)
    : subscriptions;
  if (inferredQualifier && matches.length > 0) {
    matches = matches.filter(
      (subscription) =>
        subscription.channel === inferredQualifier ||
        subscription.channel === "*" ||
        subscription.name === inferredQualifier ||
        subscription.name === "*" ||
        (isPlainObject(subscription.filter) &&
          (subscription.filter.channel === inferredQualifier ||
            subscription.filter.channel === "*" ||
            subscription.filter.name === inferredQualifier ||
            subscription.filter.name === "*")),
    );
  }
  if (matches.length > 0 && message) {
    for (const key of ["channel", "accountId", "senderId", "chatId", "messageType"] as const) {
      const actual = message[key];
      if (typeof actual !== "string" || !actual) continue;
      const declared = matches.filter(
        (subscription) =>
          typeof subscription[key] === "string" ||
          (isPlainObject(subscription.filter) && typeof subscription.filter[key] === "string"),
      );
      if (declared.length === 0) continue;
      matches = declared.filter(
        (subscription) =>
          subscription[key] === actual ||
          subscription[key] === "*" ||
          (isPlainObject(subscription.filter) &&
            (subscription.filter[key] === actual || subscription.filter[key] === "*")),
      );
    }
  }
  if (matches.length > 0 && webhook && typeof webhook.name === "string") {
    const declared = matches.filter(
      (subscription) =>
        typeof subscription.name === "string" ||
        (isPlainObject(subscription.filter) && typeof subscription.filter.name === "string"),
    );
    if (declared.length > 0)
      matches = declared.filter(
        (subscription) =>
          subscription.name === webhook.name ||
          subscription.name === "*" ||
          (isPlainObject(subscription.filter) &&
            (subscription.filter.name === webhook.name || subscription.filter.name === "*")),
      );
  }
  return matches.length === 1
    ? matches[0]
    : !inferredEventType && subscriptions.length === 1
      ? subscriptions[0]
      : null;
}

function resolveTriggerSubscriptions(params: Record<string, unknown>): Record<string, unknown>[] {
  const direct = Array.isArray(params.triggerSubscriptions) ? params.triggerSubscriptions : null;
  const report = isPlainObject(params.compileReport) ? params.compileReport : null;
  const nested =
    report && Array.isArray(report.triggerSubscriptions) ? report.triggerSubscriptions : null;
  return (direct ?? nested ?? []).filter(isPlainObject);
}

function resolveLegacySmokeInput(params: Record<string, unknown>): Record<string, unknown> | null {
  if (isPlainObject(params.smokeInput)) return params.smokeInput;
  const report = isPlainObject(params.compileReport) ? params.compileReport : null;
  const testMode = report && isPlainObject(report.testMode) ? report.testMode : null;
  const candidate = testMode?.acceptanceSmokeInput ?? testMode?.smokeInput;
  return isPlainObject(candidate) ? candidate : null;
}

function isTriggerTapeEntry(value: unknown): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    typeof value.for === "string" &&
    value.for.startsWith("trigger:") &&
    Object.hasOwn(value, "payload")
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
