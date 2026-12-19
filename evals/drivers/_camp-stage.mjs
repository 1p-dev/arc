// Campaign helper: push a locally-authored FLOW.md to mai at flows/<name>/FLOW.md
// and wipe any prior generated artifact/build rows so a clean compile is forced.
//   node evals/drivers/_camp-stage.mjs <flowName>
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { openContext, closeContext, log } from "./concierge-helpers.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const flow = process.argv[2];
if (!flow) { console.error("usage: node evals/drivers/_camp-stage.mjs <flowName>"); process.exit(2); }
const local = join(__dirname, "_camp-flows", flow, "FLOW.md");
const src = readFileSync(local, "utf8");
const FLOWS_ROOT = process.env.EVAL_FLOWS_ROOT ?? "~/.1p/workspaces/main/flows";
const DIR = `${FLOWS_ROOT}/${flow}`;

const ctx = await openContext();
try {
  await ctx.ssh.exec(`mkdir -p ${DIR}`);
  // Wipe prior generated files + build/trigger rows; keep nothing stale.
  await ctx.ssh.exec(`cd ${DIR} && rm -f artifact.mjs manifest.json business-logic.mjs business-logic.test.mjs bindings.json bindings.schema.json bindings.smoke.json compilation-notes.md COMPILATION-NOTES.md scenarios.test.mjs plan.md REVIEW.md TESTING.md build-info.json && rm -rf node_modules`).catch(() => {});
  await ctx.ssh.queryDb(`DELETE FROM flow_builds WHERE flowName='${flow}'`).catch(() => {});
  await ctx.ssh.queryDb(`DELETE FROM flow_trigger_state WHERE flowName='${flow}'`).catch(() => {});
  const b64 = Buffer.from(src, "utf8").toString("base64");
  await ctx.ssh.exec(`echo ${b64} | base64 -d > ${DIR}/FLOW.md`);
  const bytes = (await ctx.ssh.exec(`wc -c < ${DIR}/FLOW.md`)).trim();
  log(`staged ${flow}`, `${bytes} bytes at ${DIR}/FLOW.md`);
} finally { await closeContext(ctx); }
