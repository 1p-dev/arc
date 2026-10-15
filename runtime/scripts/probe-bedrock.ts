/**
 * Live probe of the Amazon Bedrock catalogue rows (runtime/src/catalog/models/amazon-bedrock.jsonc).
 *
 * One minimal Converse request per row and per effort level its spec lists,
 * shaped exactly as an agent turn is (pi-embedded-runner/bedrock-request-shape.ts),
 * so a level the catalogue lists is proven to reach the model on the wire. With
 * --extra, the open questions the catalogue holds back on are asked too (the
 * "Live probe pending" block in the file's header): xhigh and max on Opus 5.5,
 * Sonnet 5.5 and Fable 5.1, `between_tools` on Sonnet 5.5, the thinking-binding
 * field on Haiku 5.5, cache points on GLM 5.3 and Nova 2 Lite, gpt-oss-120b's
 * reasoning_effort, Qwen3 32B's thinking switch, and whether a Bedrock API key
 * may call ListFoundationModels.
 *
 * Read-only on the account: it sends tiny prompts and lists models, nothing else.
 * It prints one JSON line per request (status, error class and message,
 * whether reasoning came back, token usage) and NEVER a credential: the AWS SDK
 * finds the credential (AWS_BEARER_TOKEN_BEDROCK, a key pair, AWS_PROFILE or a
 * role), and only its kind is printed.
 *
 *   node --import tsx scripts/probe-bedrock.ts --live --region us-east-1 [--extra] [--rows <id,id>] [--out <file>]
 *     [--allow-shared-config]
 *
 * Nothing is sent without --live, and nothing at all when the module is
 * imported rather than run. It signs with a credential in the environment
 * only, as the runtime does (agents/aws-credentials.ts); a profile in ~/.aws or
 * an instance role is used only with --allow-shared-config.
 *
 * Each request costs a few hundred tokens; a full run with --extra is roughly
 * 60 requests, well under a dollar at the catalogue's prices.
 */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { BedrockClient, ListFoundationModelsCommand } from "@aws-sdk/client-bedrock";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { detectAwsCredentialSource } from "../src/agents/aws-credentials.js";
import { planBedrockRequest, shapeBedrockPayload } from "../src/agents/pi-embedded-runner/bedrock-request-shape.js";
import { curatedRowsForProvider } from "../src/catalog/curated-models.js";

type Json = Record<string, unknown>;

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const region = arg("region") ?? process.env.AWS_REGION ?? "us-east-1";
const only = arg("rows")
  ?.split(",")
  .map((id) => id.trim());
const out = arg("out");
const extra = process.argv.includes("--extra");

function record(line: Json): void {
  const text = JSON.stringify({ at: new Date().toISOString(), region, ...line });
  console.log(text);
  if (out) {
    appendFileSync(out, `${text}\n`);
  }
}

/** An error's class and message, cut short; an AWS error message never carries the credential. */
function describeError(error: unknown): Json {
  const err = error as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  return {
    ok: false,
    status: err.$metadata?.httpStatusCode,
    error: err.name ?? "Error",
    message: String(err.message ?? error).slice(0, 400),
  };
}

let runtimeClient: BedrockRuntimeClient | undefined;
const runtime = (): BedrockRuntimeClient => (runtimeClient ??= new BedrockRuntimeClient({ region }));

/** Sends one Converse request and records what came back. */
async function converse(label: Json, input: Json): Promise<Json> {
  try {
    const response = await runtime().send(new ConverseCommand(input as never));
    const content = (response.output?.message?.content ?? []) as unknown as Json[];
    const result = {
      ok: true,
      status: response.$metadata.httpStatusCode,
      stopReason: response.stopReason,
      reasoningReturned: content.some((block) => "reasoningContent" in block),
      text: content
        .map((block) => (typeof block.text === "string" ? block.text : ""))
        .join("")
        .slice(0, 80),
      usage: response.usage,
    };
    record({ ...label, ...result });
    return result;
  } catch (error) {
    const result = describeError(error);
    record({ ...label, ...result });
    return result;
  }
}

/** A minimal request as pi-ai builds one, before the row's shape is applied. */
function basePayload(modelId: string, prompt = "Reply with the single word: ok"): Json {
  return {
    modelId,
    system: [{ text: "You are a probe. Answer in one word." }],
    messages: [{ role: "user", content: [{ text: prompt }] }],
    inferenceConfig: { maxTokens: 2048 },
  };
}

async function probeRows(): Promise<void> {
  const rows = curatedRowsForProvider("amazon-bedrock").filter((row) => !only || only.includes(row.id));
  for (const row of rows) {
    for (const level of row.effort?.levels ?? []) {
      const plan = planBedrockRequest({ provider: "amazon-bedrock", id: row.id, thinkingLevel: level, region });
      if (!plan) {
        record({ probe: "row", row: row.id, level, ok: false, error: "no plan" });
        continue;
      }
      const payload = basePayload(row.id);
      shapeBedrockPayload(payload, plan);
      await converse({ probe: "row", row: row.id, level }, payload);
    }
  }
}

/** The questions the catalogue holds back on, each sent raw. */
async function probeExtra(): Promise<void> {
  // D1: xhigh and max on the rows whose cards list them but AWS's effort table refuses them.
  for (const id of [
    "global.anthropic.claude-opus-5-5",
    "global.anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-fable-5-1",
  ]) {
    for (const effort of ["xhigh", "max"]) {
      await converse(
        { probe: "D1-effort", row: id, effort },
        {
          ...basePayload(id),
          additionalModelRequestFields: {
            thinking: { type: "adaptive", display: "summarized" },
            output_config: { effort },
          },
        },
      );
    }
  }
  // D1: Sonnet 5.5's lowest setting, which would give it an off level.
  await converse(
    { probe: "D1-between-tools", row: "global.anthropic.claude-sonnet-5-5" },
    {
      ...basePayload("global.anthropic.claude-sonnet-5-5"),
      additionalModelRequestFields: { thinking: { type: "between_tools" } },
    },
  );
  // D1: a one-hour cache point on tools.
  await converse(
    { probe: "D1-tools-cache", row: "global.anthropic.claude-opus-5-5" },
    {
      ...basePayload("global.anthropic.claude-opus-5-5"),
      toolConfig: {
        tools: [
          { toolSpec: { name: "noop", description: "Does nothing.", inputSchema: { json: { type: "object" } } } },
          { cachePoint: { type: "default", ttl: "1h" } },
        ],
      },
      additionalModelRequestFields: { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
    },
  );
  // D3: Haiku 5.5's thinking-binding field and its beta inside additionalModelRequestFields.
  await converse(
    { probe: "D3-binding", row: "global.anthropic.claude-haiku-5-5" },
    {
      ...basePayload("global.anthropic.claude-haiku-5-5"),
      additionalModelRequestFields: {
        thinking: {
          type: "adaptive",
          display: "summarized",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
        },
        output_config: { effort: "low" },
        anthropic_beta: ["thinking-binding-controls-2026-08-01"],
      },
    },
  );
  // D4 and D5: cache points with no ttl on GLM 5.3 and Nova 2 Lite.
  for (const id of ["global.zai.glm-5.3", "global.amazon.nova-2-lite-v1:0"]) {
    const payload = basePayload(id);
    (payload.system as Json[]).push({ cachePoint: { type: "default" } });
    await converse({ probe: "D4-D5-cache", row: id }, payload);
  }
  // D2: gpt-oss-120b's reasoning_effort on Converse; compare the reasoning returned at low and high.
  for (const effort of ["low", "high"]) {
    await converse(
      { probe: "D2-gpt-oss", row: "openai.gpt-oss-120b-1:0", effort },
      {
        ...basePayload("openai.gpt-oss-120b-1:0", "What is 17 times 23? Answer with the number."),
        additionalModelRequestFields: { reasoning_effort: effort },
      },
    );
  }
  // D6: DeepSeek V3.2 returns no reasoning, so its one "off" level is honest.
  await converse({ probe: "D6-deepseek", row: "deepseek.v3.2" }, basePayload("deepseek.v3.2"));
  // D7: Qwen3 32B, with and without the /no_think prompt switch.
  for (const prompt of ["What is 17 times 23?", "What is 17 times 23? /no_think"]) {
    await converse(
      { probe: "D7-qwen3", row: "qwen.qwen3-32b-v1:0", prompt },
      basePayload("qwen.qwen3-32b-v1:0", prompt),
    );
  }
  // D8: whether the credential in use may call ListFoundationModels (the connect-time key check).
  try {
    const list = await new BedrockClient({ region }).send(new ListFoundationModelsCommand({}));
    record({ probe: "D8-list-models", ok: true, count: list.modelSummaries?.length ?? 0 });
  } catch (error) {
    record({ probe: "D8-list-models", ...describeError(error) });
  }
}

const USAGE =
  "Sends real, billed Converse requests to Amazon Bedrock. Run it on purpose:\n" +
  "  node --import tsx scripts/probe-bedrock.ts --live --region us-east-1 [--extra] [--rows <id,id>] [--out <file>]\n" +
  "Add --allow-shared-config to sign with a profile in ~/.aws or an instance role when the environment holds no AWS credential.";

async function main(): Promise<void> {
  if (!process.argv.includes("--live")) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const source = detectAwsCredentialSource(process.env);
  if (!source && !process.argv.includes("--allow-shared-config")) {
    console.error(
      "No AWS credential in the environment. The SDK would fall back to ~/.aws or the instance role; " +
        "pass --allow-shared-config to allow that.",
    );
    process.exitCode = 2;
    return;
  }
  record({ probe: "start", signsWith: source?.kind ?? "aws-sdk default chain (profile file or role)", extra });
  await probeRows();
  if (extra) {
    await probeExtra();
  }
  record({ probe: "done" });
}

// Run only as a script: importing this module (a lint pass, a test) sends nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
