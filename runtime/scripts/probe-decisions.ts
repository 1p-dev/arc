/// <reference types="node" />
// scripts/ is outside the runtime's tsconfig, and nothing this file imports brings Node's types in.
/**
 * Live probe of the judge's adapters for OpenRouter and Google (their wires, judge/wires.ts, made
 * from each provider's catalogue file), which no live call has proved yet.
 *
 * One noul, one choice and one score question per model, each sent alone through the adapter the
 * judge itself builds, on the base URL the provider's connection defaults to, so the request is
 * exactly the judge's wire request. Run it from a source checkout: its development version keeps
 * every row whatever `minRuntimeVersion` it carries, so the adapter is there, and the models are
 * named here.
 *
 *   node --import tsx scripts/probe-decisions.ts --live \
 *     [--openrouter-key <file>] [--google-key <file>] \
 *     [--openrouter-models typesafe/jev-1.13,google/gemini-decision-1] [--google-models gemini-decision-1] \
 *     [--out <file>]
 *
 * Each key is read from the file named, trimmed, and NEVER printed: an error message has the key
 * cut out before it is recorded. A provider without a key file is skipped. Run it from runtime/.
 *
 * It prints one JSON line per request: the HTTP status, the time taken, the model that answered,
 * the token usage and the parsed answer (or the failure's kind, status and message). Nothing is
 * sent without --live, and nothing at all when the module is imported rather than run.
 *
 * Nine requests at the default models, each a few hundred input tokens: well under a cent.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { getKnownProvider } from "../src/agents/providers/known-providers.js";
import type { JudgementPrimitive, JudgementQuestion } from "../src/canon/judgement-contract.js";
import { judgementAdapters } from "../src/judge/judgement-providers.js";
import { JudgementError, type JudgementAdapter } from "../src/judge/types.js";

type Json = Record<string, unknown>;

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const list = (value: string | undefined, fallback: string[]): string[] =>
  value
    ? value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : fallback;

const out = arg("out");

function record(line: Json): void {
  const text = JSON.stringify({ at: new Date().toISOString(), ...line });
  console.log(text);
  if (out) {
    appendFileSync(out, `${text}\n`);
  }
}

const STATE =
  "A customer wrote to support: 'My order arrived yesterday with the screen cracked. " +
  "I need a replacement before Friday or my money back.'";

/** One question per primitive, so each primitive is proved on its own request. */
const QUESTIONS: Record<JudgementPrimitive, JudgementQuestion> = {
  noul: {
    type: "noul",
    instructions: "Is the customer asking for a refund or a replacement?",
    criteria: { true: "They ask for a refund or a replacement.", false: "They ask for neither." },
  },
  choice: {
    type: "choice",
    instructions: "Which team should handle this message?",
    criteria: {
      billing: "Payments, invoices and refunds.",
      shipping: "Damaged, late or lost deliveries.",
      technical: "A product that does not work as it should.",
    },
  },
  score: {
    type: "score",
    instructions: "How urgent is this message?",
    criteria: ["Not urgent: no deadline.", "Somewhat urgent: a deadline weeks away.", "Urgent: a deadline this week."],
  },
};

/** Reads a key file; the key itself goes nowhere but the adapter. */
function readKey(path: string): string {
  const key = readFileSync(path, "utf8").trim();
  if (!key) {
    throw new Error(`the key file ${path} is empty`);
  }
  return key;
}

/** The judge's adapter for a catalogue decision provider, as it builds it (no decisions endpoints). */
function adapterFor(provider: string): JudgementAdapter {
  const adapter = judgementAdapters({ endpoints: () => [] }).find((candidate) => candidate.provider === provider);
  if (!adapter) {
    throw new Error(`the catalogue gives ${provider} no decisions wire`);
  }
  return adapter;
}

async function probe(adapter: JudgementAdapter, model: string, apiKey: string): Promise<void> {
  const baseUrl = getKnownProvider(adapter.provider)?.baseUrl;
  const cut = (text: string) => text.split(apiKey).join("[key]").slice(0, 400);
  for (const primitive of Object.keys(QUESTIONS) as JudgementPrimitive[]) {
    const label = { provider: adapter.provider, model, primitive };
    if (!adapter.supports.includes(primitive)) {
      record({ ...label, ok: false, skipped: "the adapter does not support this primitive" });
      continue;
    }
    let status: number | undefined;
    // Wraps fetch only to read the HTTP status, which a successful adapter response does not carry.
    const fetchFn: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      status = response.status;
      return response;
    };
    const started = performance.now();
    try {
      const response = await adapter.judge({
        model,
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
        state: STATE,
        questions: { probe: QUESTIONS[primitive] },
        signal: AbortSignal.timeout(30_000),
        fetchFn,
      });
      record({
        ...label,
        ok: true,
        status,
        ms: Math.round(performance.now() - started),
        servedBy: response.model,
        usage: response.usage,
        answer: response.answers.probe,
      });
    } catch (error) {
      record({
        ...label,
        ok: false,
        status: error instanceof JudgementError ? (error.status ?? status) : status,
        ms: Math.round(performance.now() - started),
        kind: error instanceof JudgementError ? error.kind : "thrown",
        message: cut(error instanceof Error ? error.message : String(error)),
      });
    }
  }
}

const USAGE =
  "Sends real, billed decision requests to OpenRouter and Google. Run it on purpose, from runtime/:\n" +
  "  node --import tsx scripts/probe-decisions.ts --live [--openrouter-key <file>] [--google-key <file>]\n" +
  "    [--openrouter-models <id,id>] [--google-models <id,id>] [--out <file>]";

async function main(): Promise<void> {
  const openRouterKey = arg("openrouter-key");
  const googleKey = arg("google-key");
  if (!process.argv.includes("--live") || (!openRouterKey && !googleKey)) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const targets: Array<{ adapter: JudgementAdapter; models: string[]; keyFile?: string }> = [
    {
      adapter: adapterFor("openrouter"),
      models: list(arg("openrouter-models"), ["typesafe/jev-1.13", "google/gemini-decision-1"]),
      keyFile: openRouterKey,
    },
    {
      adapter: adapterFor("google"),
      models: list(arg("google-models"), ["gemini-decision-1"]),
      keyFile: googleKey,
    },
  ];
  record({
    probe: "start",
    providers: targets.filter((t) => t.keyFile).map((t) => t.adapter.provider),
  });
  for (const { adapter, models, keyFile } of targets) {
    if (!keyFile) {
      record({ provider: adapter.provider, skipped: "no key file given" });
      continue;
    }
    const apiKey = readKey(keyFile); // secret-scan-ok: read from the file named, never a literal
    for (const model of models) {
      await probe(adapter, model, apiKey);
    }
  }
  record({ probe: "done" });
}

// Run only as a script: importing this module (a lint pass, a test) sends nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
