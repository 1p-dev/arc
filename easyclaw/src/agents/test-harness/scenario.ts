export interface TestHarnessUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

interface TimedStep {
  usage?: TestHarnessUsage;
  /** Delay before response headers or the first SSE event. */
  delayMs?: number;
  /** Delay between streamed text chunks. */
  chunkDelayMs?: number;
}

export type TestHarnessStep =
  | (TimedStep & { type: "text"; text: string })
  | (TimedStep & {
      type: "tool_call";
      name: string;
      arguments?: Record<string, unknown> | string;
      id?: string;
      /**
       * How Anthropic Messages delivers the arguments. `delta` (the default) is
       * the conforming shape: an empty `input` on `content_block_start` followed
       * by `input_json_delta` chunks. `inline` is the non-streaming shape some
       * Anthropic-compatible relays emit instead -- the complete `input` on
       * `content_block_start` and no delta at all. Ignored by the OpenAI paths,
       * which have no inline slot for arguments.
       */
      argumentsDelivery?: "delta" | "inline";
    })
  | (TimedStep & {
      type: "malformed_tool_call";
      name: string;
      arguments: string;
      id?: string;
    })
  | (TimedStep & {
      type: "refusal";
      stop?: "refusal" | "sensitive";
      explanation?: string;
    })
  | { type: "fail"; status?: number; mode?: string; message?: string }
  | { type: "cooldown"; minutes: number; message?: string }
  | { type: "disconnect"; delayMs?: number; afterChunks?: number }
  | (TimedStep & { type: "stall"; durationMs: number; text?: string });

export interface TestHarnessScenario {
  steps: TestHarnessStep[];
}

export interface TestHarnessCapture {
  id: string;
  receivedAt: string;
  protocol: "openai-chat" | "openai-responses" | "anthropic-messages";
  method: string;
  path: string;
  headers: Record<string, string | string[]>;
  /** Header names, casing, order, and duplicates exactly as received by Node. */
  rawHeaders: string[];
  rawBody: string;
  body: unknown;
  sessionId?: string;
  runId?: string;
  scenarioId?: string;
  scenarioStep?: number;
  /** Input estimate used by the harness context-window check. */
  estimatedInputTokens: number;
  /** Advertised model window resolved by the harness, when the model exists. */
  contextWindow?: number;
  /** HTTP status written by the harness after the response path completed. */
  responseStatus?: number;
  /** Stable provider error code when the selected response path defines one. */
  responseCode?: string;
}

export interface ClaimedTestHarnessStep {
  scenarioId: string;
  index: number;
  step: TestHarnessStep;
}

export interface ActiveTestHarnessCooldown {
  id: string;
  until: number;
  retryAfterSeconds: number;
}

interface ScenarioState {
  steps: TestHarnessStep[];
  cursor: number;
  createdAt: string;
}

const MAX_SCENARIOS = 256;
const MAX_STEPS = 100;
const MAX_CAPTURES_PER_KEY = 100;
const MAX_DELAY_MS = 60_000;
const MAX_COOLDOWN_MINUTES = 24 * 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteInteger(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : fallback;
}

function timing(value: Record<string, unknown>): TimedStep {
  const result: TimedStep = {};
  if (value.delayMs !== undefined) {
    result.delayMs = Math.min(finiteInteger(value.delayMs), MAX_DELAY_MS);
  }
  if (value.chunkDelayMs !== undefined) {
    result.chunkDelayMs = Math.min(finiteInteger(value.chunkDelayMs), MAX_DELAY_MS);
  }
  if (isRecord(value.usage)) {
    result.usage = {
      inputTokens: finiteInteger(value.usage.inputTokens), // secret-scan-ok: usage count
      outputTokens: finiteInteger(value.usage.outputTokens), // secret-scan-ok: usage count
      cacheReadTokens: finiteInteger(value.usage.cacheReadTokens), // secret-scan-ok: usage count
      cacheWriteTokens: finiteInteger(value.usage.cacheWriteTokens), // secret-scan-ok: usage count
    };
  }
  return result;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function normalizeStep(value: unknown, index: number): TestHarnessStep {
  if (!isRecord(value)) {
    throw new Error(`steps[${index}] must be an object`);
  }
  const type = requiredString(value.type, `steps[${index}].type`);
  const timed = timing(value);
  switch (type) {
    case "text":
      return { type, text: requiredString(value.text, `steps[${index}].text`), ...timed };
    case "tool_call": {
      const args = value.arguments;
      if (args !== undefined && typeof args !== "string" && !isRecord(args)) {
        throw new Error(`steps[${index}].arguments must be an object or string`);
      }
      if (
        value.argumentsDelivery !== undefined &&
        value.argumentsDelivery !== "delta" &&
        value.argumentsDelivery !== "inline"
      ) {
        throw new Error(`steps[${index}].argumentsDelivery must be "delta" or "inline"`);
      }
      return {
        type,
        name: requiredString(value.name, `steps[${index}].name`),
        ...(args === undefined ? {} : { arguments: args }),
        ...(typeof value.id === "string" && value.id ? { id: value.id } : {}),
        ...(value.argumentsDelivery === "inline" ? { argumentsDelivery: "inline" as const } : {}),
        ...timed,
      };
    }
    case "malformed_tool_call":
      return {
        type,
        name: requiredString(value.name, `steps[${index}].name`),
        arguments: requiredString(value.arguments, `steps[${index}].arguments`),
        ...(typeof value.id === "string" && value.id ? { id: value.id } : {}),
        ...timed,
      };
    case "refusal": {
      const stop = value.stop === "sensitive" ? "sensitive" : "refusal";
      return {
        type,
        stop,
        ...(typeof value.explanation === "string" ? { explanation: value.explanation } : {}),
        ...timed,
      };
    }
    case "fail": {
      const status = value.status === undefined ? undefined : finiteInteger(value.status);
      if (status !== undefined && (status < 400 || status > 599)) {
        throw new Error(`steps[${index}].status must be between 400 and 599`);
      }
      return {
        type,
        ...(status === undefined ? {} : { status }),
        ...(typeof value.mode === "string" ? { mode: value.mode } : {}),
        ...(typeof value.message === "string" ? { message: value.message } : {}),
      };
    }
    case "cooldown": {
      if (
        typeof value.minutes !== "number" ||
        !Number.isFinite(value.minutes) ||
        value.minutes <= 0
      ) {
        throw new Error(`steps[${index}].minutes must be a positive number`);
      }
      return {
        type,
        minutes: Math.min(value.minutes, MAX_COOLDOWN_MINUTES),
        ...(typeof value.message === "string" ? { message: value.message } : {}),
      };
    }
    case "disconnect":
      return {
        type,
        delayMs: Math.min(finiteInteger(value.delayMs), MAX_DELAY_MS),
        afterChunks: Math.min(finiteInteger(value.afterChunks, 1), 100),
      };
    case "stall":
      return {
        type,
        durationMs: Math.min(finiteInteger(value.durationMs), MAX_DELAY_MS),
        ...(typeof value.text === "string" ? { text: value.text } : {}),
        ...timed,
      };
    default:
      throw new Error(`steps[${index}].type is not supported: ${type}`);
  }
}

export function parseTestHarnessScenario(value: unknown): TestHarnessScenario {
  if (!isRecord(value)) {
    throw new Error("scenario body must be an object");
  }
  const rawSteps = Array.isArray(value.steps)
    ? value.steps
    : Array.isArray(value.turns)
      ? value.turns
      : undefined;
  if (!rawSteps) {
    throw new Error("scenario must contain a steps or turns array");
  }
  if (rawSteps.length === 0 || rawSteps.length > MAX_STEPS) {
    throw new Error(`scenario must contain between 1 and ${MAX_STEPS} steps`);
  }
  return { steps: rawSteps.map(normalizeStep) };
}

export class TestHarnessState {
  private readonly scenarios = new Map<string, ScenarioState>();
  private readonly captures = new Map<string, TestHarnessCapture[]>();
  private readonly cooldowns = new Map<string, number>();

  setScenario(id: string, scenario: TestHarnessScenario): void {
    if (!this.scenarios.has(id) && this.scenarios.size >= MAX_SCENARIOS) {
      const oldest = this.scenarios.keys().next().value as string | undefined;
      if (oldest) this.scenarios.delete(oldest);
    }
    this.scenarios.set(id, {
      steps: scenario.steps,
      cursor: 0,
      createdAt: new Date().toISOString(),
    });
  }

  getScenario(
    id: string,
  ):
    | { id: string; cursor: number; total: number; remaining: number; createdAt: string }
    | undefined {
    const state = this.scenarios.get(id);
    if (!state) return undefined;
    return {
      id,
      cursor: state.cursor,
      total: state.steps.length,
      remaining: Math.max(0, state.steps.length - state.cursor),
      createdAt: state.createdAt,
    };
  }

  deleteScenario(id: string): boolean {
    return this.scenarios.delete(id);
  }

  claimStep(candidateIds: readonly (string | undefined)[]): ClaimedTestHarnessStep | undefined {
    for (const id of candidateIds) {
      if (!id) continue;
      const state = this.scenarios.get(id);
      if (!state || state.cursor >= state.steps.length) continue;
      const index = state.cursor;
      state.cursor += 1;
      return { scenarioId: id, index, step: state.steps[index] };
    }
    return undefined;
  }

  startCooldown(id: string, minutes: number, nowMs = Date.now()): ActiveTestHarnessCooldown {
    if (!Number.isFinite(minutes) || minutes <= 0) {
      throw new Error("cooldown minutes must be a positive number");
    }
    const boundedMinutes = Math.min(minutes, MAX_COOLDOWN_MINUTES);
    const until = nowMs + boundedMinutes * 60_000;
    this.cooldowns.set(id, until);
    return {
      id,
      until,
      retryAfterSeconds: Math.max(1, Math.ceil((until - nowMs) / 1000)),
    };
  }

  getActiveCooldown(
    candidateIds: readonly (string | undefined)[],
    nowMs = Date.now(),
  ): ActiveTestHarnessCooldown | undefined {
    for (const id of candidateIds) {
      if (!id) continue;
      const until = this.cooldowns.get(id);
      if (until === undefined) continue;
      if (until <= nowMs) {
        this.cooldowns.delete(id);
        continue;
      }
      return {
        id,
        until,
        retryAfterSeconds: Math.max(1, Math.ceil((until - nowMs) / 1000)),
      };
    }
    return undefined;
  }

  recordCapture(capture: TestHarnessCapture, keys: readonly (string | undefined)[]): void {
    for (const key of new Set(keys.filter((value): value is string => Boolean(value)))) {
      const existing = this.captures.get(key) ?? [];
      existing.push(capture);
      if (existing.length > MAX_CAPTURES_PER_KEY) {
        existing.splice(0, existing.length - MAX_CAPTURES_PER_KEY);
      }
      this.captures.set(key, existing);
    }
  }

  getCaptures(id: string): readonly TestHarnessCapture[] {
    return this.captures.get(id) ?? [];
  }

  clearCaptures(id: string): boolean {
    return this.captures.delete(id);
  }

  clear(id: string): void {
    this.scenarios.delete(id);
    this.captures.delete(id);
    this.cooldowns.delete(id);
  }
}
