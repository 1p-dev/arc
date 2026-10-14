import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createFlowdownCheckCapabilitiesTool,
  inspectFlowdownOperatorPreflight,
  resolveFlowdownReferencePaths,
} from "../../runtime/src/agents/tools/flowdown/flowdown-check-capabilities.js";

const temporaryPaths: string[] = [];

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "flowdown-reference-db-"));
  temporaryPaths.push(root);
  setDbPathForTests(join(root, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("Flowdown reference paths", () => {
  it("returns the shipped catalogue and examples without a filesystem scan", () => {
    const paths = resolveFlowdownReferencePaths();

    expect(paths).not.toBeNull();
    expect(paths?.referenceCataloguePath.replaceAll("\\", "/")).toMatch(
      /flowdown\/runtime\/js\/lib\/CATALOGUE\.md$/,
    );
    expect(paths?.examplesPath.replaceAll("\\", "/")).toMatch(
      /flowdown\/runtime\/js\/lib\/examples$/,
    );
    expect(existsSync(paths!.referenceCataloguePath)).toBe(true);
    expect(existsSync(paths!.examplesPath)).toBe(true);
  });

  it("binds an operator pre-flight marker to the current source hash", () => {
    const root = mkdtempSync(join(tmpdir(), "flowdown-operator-preflight-"));
    temporaryPaths.push(root);
    const flowDir = join(root, "flows", "example");
    mkdirSync(flowDir, { recursive: true });
    const flowPath = join(flowDir, "FLOW.md");
    const source = "# Flow: example\n\n## Steps\n\n### Work\n\nDo it.\n";
    const hash = createHash("sha256").update(source).digest("hex");
    const reviewBody = "# Review";
    const reviewHash = createHash("sha256").update(reviewBody).digest("hex");
    writeFileSync(flowPath, source);
    writeFileSync(
      join(flowDir, "REVIEW.md"),
      `${reviewBody}\n\n## Operator pre-flight\n\n- Source SHA-256: \`${hash}\`\n- Review SHA-256: \`${reviewHash}\`\n- Status: complete\n- Unresolved operator inputs: none\n`,
    );

    expect(inspectFlowdownOperatorPreflight(flowPath, source)).toMatchObject({
      status: "complete",
      sourceHash: hash,
      recordedSourceHash: hash,
      reviewHash,
      recordedReviewHash: reviewHash,
      reviewFilePresent: true,
      token: expect.stringMatching(/^[a-f0-9]{64}$/), // secret-scan-ok: validates nonce shape only.
    });
    expect(inspectFlowdownOperatorPreflight(flowPath, `${source}\nChanged.\n`)).toMatchObject({
      status: "stale",
      token: null,
    });
    writeFileSync(
      join(flowDir, "REVIEW.md"),
      `${reviewBody}\n\nA later operator decision.\n\n## Operator pre-flight\n\n- Source SHA-256: ${hash}\n- Review SHA-256: ${reviewHash}\n- Status: complete\n- Unresolved operator inputs: none\n`,
    );
    expect(inspectFlowdownOperatorPreflight(flowPath, source)).toMatchObject({
      status: "stale",
      token: null,
    });
  });

  it("rejects missing or unresolved operator pre-flight records", () => {
    const root = mkdtempSync(join(tmpdir(), "flowdown-operator-preflight-"));
    temporaryPaths.push(root);
    const flowPath = join(root, "FLOW.md");
    const source = "# Flow: example\n";
    writeFileSync(flowPath, source);
    expect(inspectFlowdownOperatorPreflight(flowPath, source).status).toBe("missing");

    const hash = createHash("sha256").update(source).digest("hex");
    const reviewHash = createHash("sha256").update("").digest("hex");
    writeFileSync(
      join(root, "REVIEW.md"),
      `## Operator pre-flight\n\n- Source SHA-256: ${hash}\n- Review SHA-256: ${reviewHash}\n- Status: complete\n- Unresolved operator inputs: recipient choice\n`,
    );
    expect(inspectFlowdownOperatorPreflight(flowPath, source)).toMatchObject({
      status: "unresolved",
      token: null,
    });
    writeFileSync(
      join(root, "REVIEW.md"),
      `## Operator pre-flight\n\n- Source SHA-256: ${hash}\n- Review SHA-256: ${reviewHash}\n- Status: complete\n- Unresolved operator inputs: none\n\n## Later decision\n\nChanged after sign-off.\n`,
    );
    expect(inspectFlowdownOperatorPreflight(flowPath, source)).toMatchObject({
      status: "missing",
      token: null,
    });
  });

  it("keeps plain text and H3 content appended after an old marker in the review hash", () => {
    const root = mkdtempSync(join(tmpdir(), "flowdown-operator-preflight-"));
    temporaryPaths.push(root);
    const flowPath = join(root, "FLOW.md");
    const reviewPath = join(root, "REVIEW.md");
    const source = "# Flow: example\n";
    const reviewBody = "# Review\n\nAll known choices are resolved.";
    writeFileSync(flowPath, source);
    const sourceHash = createHash("sha256").update(source).digest("hex");
    const reviewHash = createHash("sha256").update(reviewBody).digest("hex");
    const marker = `\n\n## Operator pre-flight\n\n- Source SHA-256: ${sourceHash}\n- Review SHA-256: ${reviewHash}\n- Status: complete\n- Unresolved operator inputs: none\n`;

    for (const appended of [
      "A later plain-text decision.\n",
      "### Later detail\n\nA decision recorded under an H3.\n",
    ]) {
      writeFileSync(reviewPath, `${reviewBody}${marker}\n${appended}`);
      const report = inspectFlowdownOperatorPreflight(flowPath, source);
      expect(report).toMatchObject({ status: "missing", token: null });
      expect(report.reviewHash).not.toBe(reviewHash);
    }
  });

  it("does not dispatch a signed source while a declared capability is missing", async () => {
    const root = mkdtempSync(join(tmpdir(), "flowdown-capability-dispatch-"));
    temporaryPaths.push(root);
    const flowDir = join(root, "flows", "capability-gate");
    mkdirSync(flowDir, { recursive: true });
    const flowPath = join(flowDir, "FLOW.md");
    const source = `# Flow: capability-gate

## Trigger
Manual run.

## Requires
- \`skill:missing-capability\` - required test capability.

## Steps

### Run capability
- **RUN SKILL:** \`missing-capability\`
- **RETURN**
`;
    const reviewBody = "# Review";
    const sourceHash = createHash("sha256").update(source).digest("hex");
    const reviewHash = createHash("sha256").update(reviewBody).digest("hex");
    writeFileSync(flowPath, source);
    writeFileSync(
      join(flowDir, "REVIEW.md"),
      `${reviewBody}\n\n## Operator pre-flight\n\n- Source SHA-256: ${sourceHash}\n- Review SHA-256: ${reviewHash}\n- Status: complete\n- Unresolved operator inputs: none\n`,
    );

    const result = await createFlowdownCheckCapabilitiesTool(root).execute("capabilities", {
      path: flowPath,
      available: [],
    });
    const report = JSON.parse(result.content[0].text);

    expect(report).toMatchObject({
      ready: false,
      readyForJobDispatch: false,
      operatorPreflight: { status: "complete" },
      dispatchPermit: null,
    });
  });
});
