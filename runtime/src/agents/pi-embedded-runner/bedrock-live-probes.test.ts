import { describe, it } from "vitest";

// The live probes Amazon Bedrock still needs (2026-10-15: no AWS credential on
// the development machine). Each is a question only a real request answers;
// `node --import tsx scripts/probe-bedrock.ts --live --region us-east-1 --extra` asks
// them, and the catalogue's "Live probe pending" block says what each decides.
// Turn a todo into a test, or delete it, as its probe lands.
describe("Amazon Bedrock live probes (pending a real credential)", () => {
  it.todo("D1: every listed level of every Claude row dispatches, with a Bedrock API key in us-east-1 and with SigV4");
  it.todo("D1: xhigh and max on Opus 5.5, Sonnet 5.5 and Fable 5.1 (added to the rows only if accepted)");
  it.todo("D1: thinking between_tools on Sonnet 5.5 (adds its off level if accepted)");
  it.todo("D1: a one-hour cache point on tools, and a multi-turn tool loop replaying signed reasoningContent");
  it.todo("D2: gpt-oss-120b takes additionalModelRequestFields.reasoning_effort (the row is added only then)");
  it.todo("D3: Haiku 5.5 takes thinking.block_binding and its beta inside additionalModelRequestFields");
  it.todo("D4: GLM 5.3 at every level low to max, and a Converse cache point with no ttl");
  it.todo("D5: Nova 2 Lite reasoningConfig off, low, medium, and high with no token limit; a cache point with no ttl");
  it.todo("D6: DeepSeek V3.2 returns no reasoningContent, so its one off level is honest");
  it.todo("D7: Qwen3 32B has a request field or prompt switch that toggles reasoningContent (optional)");
  it.todo(
    "D8: a Bedrock API key's wrong-region error text, whether it may call ListFoundationModels, and its ABSK prefix",
  );
  it.todo("D9: host credentials: an instance role with the opt-in; ECS and web identity without it");
  it.todo("D10: with AWS_REGION unlike a vault key's region, requests still go to the key's region (live)");
});
