import { describe, expect, it } from "vitest";
import { PlatformRefusalError } from "../agents/tools/tool-refusal.js";
import { SIDEKICK_SHELL_CAP_PREFIX } from "../infra/sidekick-contract.js";
import type { WebhookEndpoint } from "../infra/webhook-endpoints.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import {
  describeRunNoticeReferencesInCommand,
  describeRunNoticeReferencesInEnv,
  findRunNoticeReferences,
  formatRunNoticeRef,
  prepareNodeShellRunNoticeSecrets,
  type ResolveRunNoticeRefDeps,
} from "./exec-ref.js";
import { SESSION_NOTICE_KIND } from "./mint.js";

const SIDEKICK: NodeListNode = {
  nodeId: "sidekick-1",
  displayName: "Sam's PC",
  platform: "linux",
  connected: true,
  commands: ["shell.run", "shell.close"],
  caps: ["vault.substitute"],
};

const NO_SUB_SIDEKICK: NodeListNode = { ...SIDEKICK, caps: [] };

const SESSION_A = "agent:main:aa:chat-a";
const SESSION_B = "agent:main:aa:chat-b";
const SLUG_A = "rn_SynthExecRefTokenAAAAAA"; // secret-scan-ok: synthetic fixture
const SLUG_B = "rn_SynthExecRefTokenBBBBBB"; // secret-scan-ok: synthetic fixture
const URL_A = `https://arc.example.com/webhooks/${SLUG_A}`;
const URL_B = `https://arc.example.com/webhooks/${SLUG_B}`;

function makeEndpoint(overrides: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: "whk_aaa111",
    name: SLUG_A,
    kind: SESSION_NOTICE_KIND,
    target: { sessionKey: SESSION_A },
    source: "agent",
    owner: "main",
    creator: "main",
    auth: { mode: "path" },
    oneShot: true,
    contentTypes: ["application/json"],
    maxBytes: 4096,
    createdAt: 1_000,
    expiresAt: 100_000,
    revokedAt: null,
    revokedReason: null,
    fireCount: 0,
    lastFiredAt: null,
    lastError: null,
    ...overrides,
  } as WebhookEndpoint;
}

function makeDeps(endpoints: Record<string, WebhookEndpoint | null>, overrides: Partial<ResolveRunNoticeRefDeps> = {}) {
  return {
    now: () => 50_000,
    getEndpointById: (id) => endpoints[id] ?? null,
    publicBaseUrl: () => "https://arc.example.com",
    ...overrides,
  } satisfies ResolveRunNoticeRefDeps;
}

describe("run_notice:{id} references for exec", () => {
  it("formats valid endpoint ids and rejects invalid ones", () => {
    expect(formatRunNoticeRef("whk_aaa111")).toBe("run_notice:{whk_aaa111}");
    expect(() => formatRunNoticeRef("../escape")).toThrow();
    expect(() => formatRunNoticeRef("notanid")).toThrow();
  });

  it("finds valid and malformed run_notice references in text", () => {
    expect(findRunNoticeReferences("plain text")).toEqual([]);
    expect(findRunNoticeReferences("a run_notice:{whk_1} b run_notice:{../bad} c run_notice:{}")).toEqual([
      { token: "run_notice:{whk_1}", id: "whk_1", valid: true }, // secret-scan-ok: handle syntax fixture
      { token: "run_notice:{../bad}", id: "../bad", valid: false }, // secret-scan-ok: malformed handle fixture
      { token: "run_notice:{}", id: "", valid: false }, // secret-scan-ok: empty handle fixture
    ]);
  });

  it("refuses any run_notice reference in command text so the URL never reaches argv or ps", () => {
    expect(describeRunNoticeReferencesInCommand("echo hello")).toBeNull();
    expect(describeRunNoticeReferencesInCommand("curl -X POST run_notice:{whk_aaa111}")).toContain("never put");
    expect(describeRunNoticeReferencesInCommand("echo run_notice:{../bad}")).toContain("never put");
  });

  it("refuses run_notice references in env on hosts that cannot substitute them", () => {
    expect(describeRunNoticeReferencesInEnv({ FOO: "bar" })).toBeNull();
    const refusal = describeRunNoticeReferencesInEnv({ RUN_NOTICE_URL: "run_notice:{whk_aaa111}" });
    expect(refusal).toContain("RUN_NOTICE_URL");
    expect(refusal).toContain('host: "node"');
  });

  it("resolves active session-owned notices in env for a Sidekick node and forgets them on demand", () => {
    const deps = makeDeps({
      whk_aaa111: makeEndpoint({ id: "whk_aaa111", name: SLUG_A }),
      whk_bbb222: makeEndpoint({ id: "whk_bbb222", name: SLUG_B }),
    });
    const secrets = prepareNodeShellRunNoticeSecrets(
      {
        node: SIDEKICK,
        command: "bash run.sh",
        env: {
          RUN_NOTICE_URL: "run_notice:{whk_aaa111}",
          SECOND_URL: "run_notice:{whk_bbb222}",
          DUP_URL: "run_notice:{whk_aaa111}",
        },
        sessionKey: SESSION_A.toUpperCase(),
      },
      deps,
    );
    expect(secrets).not.toBeNull();
    expect(secrets?.noticeIds).toEqual(["whk_aaa111", "whk_bbb222"]);
    expect(secrets?.substitutions).toEqual({
      "run_notice:{whk_aaa111}": URL_A,
      "run_notice:{whk_bbb222}": URL_B,
    });
    expect(secrets?.values).toEqual(expect.arrayContaining([URL_A, SLUG_A, URL_B, SLUG_B]));
    secrets?.forget();
    expect(secrets?.substitutions).toEqual({});
  });

  it("returns null when env contains no run_notice references", () => {
    const deps = makeDeps({});
    expect(
      prepareNodeShellRunNoticeSecrets(
        { node: SIDEKICK, command: "echo hi", env: { PATH: "/usr/bin" }, sessionKey: SESSION_A },
        deps,
      ),
    ).toBeNull();
  });

  it("refuses another session's active notice with the same refusal as a missing one", () => {
    const deps = makeDeps({ whk_aaa111: makeEndpoint({ id: "whk_aaa111", target: { sessionKey: SESSION_A } }) });
    let wrongSessionError: unknown;
    let missingError: unknown;
    try {
      prepareNodeShellRunNoticeSecrets(
        { node: SIDEKICK, command: "echo hi", env: { U: "run_notice:{whk_aaa111}" }, sessionKey: SESSION_B },
        deps,
      );
    } catch (err) {
      wrongSessionError = err;
    }
    try {
      prepareNodeShellRunNoticeSecrets(
        { node: SIDEKICK, command: "echo hi", env: { U: "run_notice:{whk_missing}" }, sessionKey: SESSION_B },
        deps,
      );
    } catch (err) {
      missingError = err;
    }
    expect(wrongSessionError).toBeInstanceOf(PlatformRefusalError);
    expect(missingError).toBeInstanceOf(PlatformRefusalError);
    // Neither leaks whether the other session's id exists.
    expect((wrongSessionError as Error).message.replace("whk_aaa111", "ID")).toBe(
      (missingError as Error).message.replace("whk_missing", "ID"),
    );
  });

  it("refuses revoked, expired, non-session_notice, and malformed references", () => {
    const deps = makeDeps({
      whk_revoked: makeEndpoint({ id: "whk_revoked", revokedAt: 40_000, revokedReason: "one_shot_fired" }),
      whk_expired: makeEndpoint({ id: "whk_expired", expiresAt: 50_000 }),
      whk_otherkind: makeEndpoint({ id: "whk_otherkind", kind: "one_shot" as WebhookEndpoint["kind"] }),
    });
    for (const token of [
      "run_notice:{whk_revoked}",
      "run_notice:{whk_expired}",
      "run_notice:{whk_otherkind}",
      "run_notice:{../escape}",
      "run_notice:{ whk_aaa111 }",
      "run_notice:{}",
    ]) {
      expect(() =>
        prepareNodeShellRunNoticeSecrets(
          { node: SIDEKICK, command: "echo hi", env: { U: token }, sessionKey: SESSION_A },
          deps,
        ),
      ).toThrow(PlatformRefusalError);
    }
  });

  it("refuses command-position refs, nodes without vault.substitute, missing sessionKey, and missing public URL", () => {
    const deps = makeDeps({ whk_aaa111: makeEndpoint() });
    expect(() =>
      prepareNodeShellRunNoticeSecrets(
        { node: SIDEKICK, command: "curl run_notice:{whk_aaa111}", env: {}, sessionKey: SESSION_A },
        deps,
      ),
    ).toThrow(PlatformRefusalError);
    expect(() =>
      prepareNodeShellRunNoticeSecrets(
        { node: NO_SUB_SIDEKICK, command: "echo hi", env: { U: "run_notice:{whk_aaa111}" }, sessionKey: SESSION_A },
        deps,
      ),
    ).toThrow(PlatformRefusalError);
    expect(() =>
      prepareNodeShellRunNoticeSecrets(
        { node: SIDEKICK, command: "echo hi", env: { U: "run_notice:{whk_aaa111}" }, sessionKey: "" },
        deps,
      ),
    ).toThrow(PlatformRefusalError);
    expect(() =>
      prepareNodeShellRunNoticeSecrets(
        { node: SIDEKICK, command: "echo hi", env: { U: "run_notice:{whk_aaa111}" }, sessionKey: SESSION_A },
        makeDeps({ whk_aaa111: makeEndpoint() }, { publicBaseUrl: () => null }),
      ),
    ).toThrow(PlatformRefusalError);
  });

  it("fails closed on Windows, PowerShell/cmd shells, and unknown node platforms", () => {
    const deps = makeDeps({ whk_aaa111: makeEndpoint() });
    const winNode: NodeListNode = { ...SIDEKICK, platform: "windows" };
    const unknownNode: NodeListNode = { ...SIDEKICK, platform: undefined };
    const pwshCapNode: NodeListNode = { ...SIDEKICK, caps: ["vault.substitute", `${SIDEKICK_SHELL_CAP_PREFIX}pwsh`] };

    expect(() =>
      prepareNodeShellRunNoticeSecrets(
        { node: winNode, command: "echo hi", env: { U: "run_notice:{whk_aaa111}" }, sessionKey: SESSION_A },
        deps,
      ),
    ).toThrow(/Windows/);
    expect(() =>
      prepareNodeShellRunNoticeSecrets(
        { node: pwshCapNode, command: "echo hi", env: { U: "run_notice:{whk_aaa111}" }, sessionKey: SESSION_A },
        deps,
      ),
    ).toThrow(/Windows/);
    expect(() =>
      prepareNodeShellRunNoticeSecrets(
        {
          node: SIDEKICK,
          shell: "pwsh",
          command: "echo hi",
          env: { U: "run_notice:{whk_aaa111}" },
          sessionKey: SESSION_A,
        },
        deps,
      ),
    ).toThrow(/not supported with shell "pwsh"/);
    expect(() =>
      prepareNodeShellRunNoticeSecrets(
        { node: unknownNode, command: "echo hi", env: { U: "run_notice:{whk_aaa111}" }, sessionKey: SESSION_A },
        deps,
      ),
    ).toThrow(/did not report a macOS or Linux platform/);
  });
});
