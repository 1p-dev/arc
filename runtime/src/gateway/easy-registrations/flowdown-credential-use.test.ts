/**
 * A credential the manifest declares must be one the artifact calls.
 *
 * A build on mai
 * declared `frank_gmail`, passed the dry-open ("openable"), passed 5/5
 * acceptance cases on injected fixtures, and its first real run returned
 * `mailbox_unavailable` -- because artifact.mjs never called
 * rt.credentials at all. The artifact below is that build's, byte for byte.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateDeclaredCredentialsAreUsed } from "./flowRuntimeGateway.js";

const LIVE_ARTIFACT =
  "import { FlowdownRuntime } from 'flowdown-runtime';\nimport { runArtifact, validateEntryPointInput } from 'flowdown-runtime/helpers';\nimport { parseDate, maltaBounds, countPages } from './business-logic.mjs';\nexport const INPUT_SCHEMA={type:'object',additionalProperties:false,required:['date'],properties:{date:{type:'string'}}};\nfunction readonlyList(rt) { const data=rt.input?.direct??rt.input?.input??rt.input??{}; const injected=data.gmailList; if (typeof injected==='function') return injected; if (Array.isArray(data.pages)) { return async ({pageToken})=>data.pages[pageToken?Number(pageToken):0]??{messages:[]}; } throw Object.assign(new Error('read-only mailbox client unavailable'),{code:'mailbox_unavailable'}); }\nexport async function main(rtOverride) { const rt=rtOverride??FlowdownRuntime.fromEnv(); await rt.log('info','inbox_count_started',{reason:rt.reason}); if(rt.reason!=='direct') return rt.result({ok:true,code:'unsupported_reason'}); let input; try { input=validateEntryPointInput({date:(rt.input?.direct??rt.input?.input??rt.input??{}).date},INPUT_SCHEMA); } catch { return rt.result({ok:true,code:'invalid_date'}); } if(!parseDate(input.date)) return rt.result({ok:true,code:'invalid_date'}); const bounds=maltaBounds(input.date); try { const list=readonlyList(rt); let count; try { count=await countPages(list,bounds); } catch(err) { if(!err?.transient) throw err; count=await countPages(list,bounds); } await rt.log('info','inbox_count_completed',{count}); return rt.result({ok:true,code:'counted',count}); } catch(err) { await rt.log('error','inbox_count_failed',{code:err?.code??'mailbox_unavailable'}); return rt.result({ok:true,code:err?.code??'mailbox_unavailable'}); } }\nif(import.meta.url===`file://${process.argv[1]}`) runArtifact(main);\n";
const LIVE_MANIFEST =
  '{"flowName":"inbox-day-count-run2","flowPath":"/home/operator/.openclaw/workspaces/default/flows/inbox-day-count-run2/FLOW.md","sourceHash":"3a93efc522740253233d8424d0f1e2ccb4668c994255ed718e53134575cb407a","artifact":{"command":"node","args":["artifact.mjs"],"cwd":"/home/operator/.openclaw/workspaces/default/flows/inbox-day-count-run2"},"entryPoint":{"inputSchema":{"type":"object","required":["date"],"properties":{"date":{"type":"string"}}}},"triggerSubscriptions":[],"bindings":{"credentials":[{"name":"frank_gmail","connectionRef":{"source":"connection","provider":"easy","adapter":"google-workspace","id":"e0ebb2ad-2ab5-4f61-99f9-0dba7f67aef1"},"capability":"gmail","access":"readonly"}]}}\n';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "flowdown-credential-use-"));
  mkdirSync(join(dir, "flows", "inbox-day-count-run2"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function flowDir() {
  return join(dir, "flows", "inbox-day-count-run2");
}
function write(name: string, text: string) {
  writeFileSync(join(flowDir(), name), text);
}
function params() {
  return {
    flowPath: join(flowDir(), "FLOW.md"),
    artifactCwd: flowDir(),
    artifact: { command: "node", args: ["artifact.mjs"], cwd: flowDir() } as any,
  };
}

describe("a declared credential must be called by the artifact", () => {
  it("refuses the live build: declares frank_gmail, never calls it", () => {
    write("manifest.json", LIVE_MANIFEST);
    write("artifact.mjs", LIVE_ARTIFACT);
    write("FLOW.md", "# Flow: inbox-day-count-run2\n");

    expect(() => validateDeclaredCredentialsAreUsed(params())).toThrow(
      /declares 'frank_gmail' but no artifact module calls rt\.credentials\.use\("frank_gmail"/,
    );
    // And it says what to do, not just what is wrong.
    expect(() => validateDeclaredCredentialsAreUsed(params())).toThrow(/inject fixtures only under FLOWDOWN_TEST_MODE/);
  });

  it("accepts the artifact once it makes the real call (the inversion)", () => {
    write("manifest.json", LIVE_MANIFEST);
    write("FLOW.md", "# Flow\n");
    write(
      "artifact.mjs",
      [
        'import { FlowdownRuntime } from "flowdown-runtime";',
        "export async function main(rt = FlowdownRuntime.fromEnv()) {",
        '  const page = await rt.credentials.use("frank_gmail", { method: "GET", url: "https://gmail.googleapis.com/gmail/v1/users/me/messages" });',
        '  return rt.result({ ok: true, code: "counted", count: (page.json?.messages ?? []).length });',
        "}",
        "runArtifact(main);",
      ].join("\n"),
    );
    expect(() => validateDeclaredCredentialsAreUsed(params())).not.toThrow();
  });

  it("finds the call in a local module the artifact imports, under the vault alias and request verb", () => {
    write("manifest.json", LIVE_MANIFEST);
    write("FLOW.md", "# Flow\n");
    write(
      "artifact.mjs",
      'import { count } from "./gmail-read-client.mjs";\nexport async function main(rt) { return rt.result(await count(rt)); }\nrunArtifact(main);\n',
    );
    write(
      "gmail-read-client.mjs",
      "export async function count(rt) { const r = await rt.vault.request('frank_gmail', { method: 'GET', url: 'x' }); return { ok: true, count: 0 }; }\n",
    );
    expect(() => validateDeclaredCredentialsAreUsed(params())).not.toThrow();
  });

  it("does not count release alone as a use", () => {
    write("manifest.json", LIVE_MANIFEST);
    write("FLOW.md", "# Flow\n");
    write(
      "artifact.mjs",
      'export async function main(rt) { await rt.credentials.release("frank_gmail"); return rt.result({ ok: true }); }\nrunArtifact(main);\n',
    );
    expect(() => validateDeclaredCredentialsAreUsed(params())).toThrow(/no artifact module calls/);
  });

  it("is silent for a flow that declares no credentials", () => {
    write("manifest.json", JSON.stringify({ bindings: { credentials: [] } }));
    write("FLOW.md", "# Flow\n");
    write("artifact.mjs", "export async function main(rt) { return rt.result({ ok: true }); }\nrunArtifact(main);\n");
    expect(() => validateDeclaredCredentialsAreUsed(params())).not.toThrow();
  });
});
