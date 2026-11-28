import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createFcmAccessTokenSource,
  type FcmServiceAccount,
  isFcmTokenGone,
  parseFcmServiceAccount,
  resolveFcmServiceAccountFromEnv,
  sendFcmMessage,
  signFcmAssertion,
} from "./push-fcm.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
// Trimmed, as the parser keeps it: the PEM's last line break is not part of the key.
const PRIVATE_KEY_PEM = privateKey.export({ format: "pem", type: "pkcs8" }).toString().trim();

const ACCOUNT: FcmServiceAccount = {
  projectId: "sidekick-test",
  clientEmail: "push@sidekick-test.iam.gserviceaccount.com", // secret-scan-ok: a made-up value for the test
  privateKey: PRIVATE_KEY_PEM, // secret-scan-ok: a made-up value for the test
  tokenUri: "https://oauth2.example.test/token",
};

function serviceAccountJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "service_account",
    project_id: ACCOUNT.projectId,
    client_email: ACCOUNT.clientEmail,
    private_key: PRIVATE_KEY_PEM, // secret-scan-ok: a made-up value for the test
    token_uri: ACCOUNT.tokenUri,
    ...overrides,
  });
}

/** The address and the text body of a fetch call, without leaning on how an object prints. */
function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function bodyOf(init: RequestInit | undefined): string {
  return typeof init?.body === "string" ? init.body : "";
}

type FetchCall = { url: string; init: RequestInit; body: string };

/** A fetch that records each call and answers from a queue of bodies. */
function fakeFetch(answers: Array<{ status?: number; body: unknown }>) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: urlOf(input), init: init ?? {}, body: bodyOf(init) });
    const answer = answers.shift();
    if (!answer) {
      throw new Error("the fake endpoint was asked more often than the test allowed");
    }
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function decodeJwtPart(part: string | undefined): Record<string, unknown> {
  return JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("the Firebase service account", () => {
  it("is read from the four fields a send needs", () => {
    expect(parseFcmServiceAccount(serviceAccountJson())).toEqual({ ok: true, value: ACCOUNT });
  });

  it("takes a key whose line breaks arrived escaped, as an inline environment value carries them", () => {
    const parsed = parseFcmServiceAccount(serviceAccountJson({ private_key: PRIVATE_KEY_PEM.replace(/\n/g, "\\n") })); // secret-scan-ok: a made-up value for the test
    expect(parsed).toEqual({ ok: true, value: ACCOUNT });
  });

  it("falls back to Google's token endpoint when the file names none", () => {
    const parsed = parseFcmServiceAccount(serviceAccountJson({ token_uri: undefined }));
    expect(parsed.ok && parsed.value.tokenUri).toBe("https://oauth2.googleapis.com/token");
  });

  it.each([
    ["not json", "{"],
    ["an array", "[]"],
    ["no project", serviceAccountJson({ project_id: "" })],
    ["no client email", serviceAccountJson({ client_email: undefined })],
    ["no key", serviceAccountJson({ private_key: " " })],
    ["a token endpoint in the clear", serviceAccountJson({ token_uri: "http://oauth2.example.test/token" })],
  ])("refuses %s", (_name, raw) => {
    expect(parseFcmServiceAccount(raw).ok).toBe(false);
  });

  it("comes from the environment inline, or from a file, the way the APNs key does", async () => {
    const inline = await resolveFcmServiceAccountFromEnv({
      PLAYER_ONE_FCM_SERVICE_ACCOUNT_JSON: serviceAccountJson(),
    } as NodeJS.ProcessEnv);
    expect(inline).toEqual({ ok: true, value: ACCOUNT });

    const dir = await mkdtemp(join(tmpdir(), "player-one-fcm-"));
    const filePath = join(dir, "service-account.json");
    await writeFile(filePath, serviceAccountJson());
    const fromFile = await resolveFcmServiceAccountFromEnv({
      PLAYER_ONE_FCM_SERVICE_ACCOUNT_PATH: filePath,
    } as NodeJS.ProcessEnv);
    expect(fromFile).toEqual({ ok: true, value: ACCOUNT });
  });

  it("says which variables to set when neither is", async () => {
    expect(await resolveFcmServiceAccountFromEnv({} as NodeJS.ProcessEnv)).toEqual({
      ok: false,
      error:
        "FCM service account missing: set PLAYER_ONE_FCM_SERVICE_ACCOUNT_JSON or PLAYER_ONE_FCM_SERVICE_ACCOUNT_PATH",
    });
  });

  it("names the path of a file it could not read", async () => {
    const missing = await resolveFcmServiceAccountFromEnv({
      PLAYER_ONE_FCM_SERVICE_ACCOUNT_PATH: "/nonexistent/service-account.json",
    } as NodeJS.ProcessEnv);
    expect(missing.ok).toBe(false);
    expect(!missing.ok && missing.error).toContain("/nonexistent/service-account.json");
  });
});

describe("minting the FCM access token", () => {
  it("signs an RS256 assertion Google's endpoint can verify with the account's public key", () => {
    const assertion = signFcmAssertion(ACCOUNT, 1_700_000_000_000);
    const [header, claims, signature] = assertion.split(".");
    expect(decodeJwtPart(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decodeJwtPart(claims)).toEqual({
      iss: ACCOUNT.clientEmail,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: ACCOUNT.tokenUri,
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
    const verified = createVerify("RSA-SHA256")
      .update(`${header}.${claims}`)
      .verify(publicKey, Buffer.from(signature ?? "", "base64url"));
    expect(verified).toBe(true);
  });

  it("trades the assertion at the account's token endpoint as a JWT bearer grant", async () => {
    const { calls, fetchImpl } = fakeFetch([{ body: { access_token: "ya29.first", expires_in: 3600 } }]);
    const source = createFcmAccessTokenSource({ fetchImpl, now: () => 1_700_000_000_000 });

    expect(await source(ACCOUNT)).toBe("ya29.first");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(ACCOUNT.tokenUri);
    expect(calls[0]?.init.method).toBe("POST");
    const form = new URLSearchParams(calls[0]?.body ?? "");
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(decodeJwtPart(form.get("assertion")?.split(".")[1]).iss).toBe(ACCOUNT.clientEmail);
  });

  it("keeps the token until a minute before it lapses, then trades again", async () => {
    let nowMs = 1_700_000_000_000;
    const { calls, fetchImpl } = fakeFetch([
      { body: { access_token: "ya29.first", expires_in: 3600 } },
      { body: { access_token: "ya29.second", expires_in: 3600 } },
    ]);
    const source = createFcmAccessTokenSource({ fetchImpl, now: () => nowMs });

    expect(await source(ACCOUNT)).toBe("ya29.first");
    nowMs += 3_539_000;
    expect(await source(ACCOUNT)).toBe("ya29.first");
    expect(calls).toHaveLength(1);

    nowMs += 2_000;
    expect(await source(ACCOUNT)).toBe("ya29.second");
    expect(calls).toHaveLength(2);
  });

  it("sends that arrive together share one trade", async () => {
    const { calls, fetchImpl } = fakeFetch([{ body: { access_token: "ya29.shared", expires_in: 3600 } }]);
    const source = createFcmAccessTokenSource({ fetchImpl, now: () => 1_700_000_000_000 });
    expect(await Promise.all([source(ACCOUNT), source(ACCOUNT), source(ACCOUNT)])).toEqual([
      "ya29.shared",
      "ya29.shared",
      "ya29.shared",
    ]);
    expect(calls).toHaveLength(1);
  });

  it("a refused trade is not kept: the error names the code, and the next send tries again", async () => {
    const { calls, fetchImpl } = fakeFetch([
      { status: 400, body: { error: "invalid_grant", error_description: "Invalid JWT for push@sidekick-test" } },
      { body: { access_token: "ya29.recovered", expires_in: 3600 } }, // secret-scan-ok: a made-up value for the test
    ]);
    const source = createFcmAccessTokenSource({ fetchImpl, now: () => 1_700_000_000_000 });

    await expect(source(ACCOUNT)).rejects.toThrow("FCM token endpoint refused: status=400 error=invalid_grant");
    expect(await source(ACCOUNT)).toBe("ya29.recovered");
    expect(calls).toHaveLength(2);
  });

  it("another account is never handed the first account's token", async () => {
    const { fetchImpl } = fakeFetch([
      { body: { access_token: "ya29.one", expires_in: 3600 } },
      { body: { access_token: "ya29.two", expires_in: 3600 } },
    ]);
    const source = createFcmAccessTokenSource({ fetchImpl, now: () => 1_700_000_000_000 });
    expect(await source(ACCOUNT)).toBe("ya29.one");
    expect(await source({ ...ACCOUNT, projectId: "another-project" })).toBe("ya29.two");
  });
});

describe("one FCM send", () => {
  const message = { token: "device-token", notification: { title: "Ready", body: "New message" } }; // secret-scan-ok: a made-up value for the test

  it("posts the message to the project's HTTP v1 endpoint with the access token", async () => {
    const { calls, fetchImpl } = fakeFetch([{ body: { name: "projects/sidekick-test/messages/0:1" } }]);
    const result = await sendFcmMessage({ account: ACCOUNT, accessToken: "ya29.token", message, fetchImpl });

    expect(result).toEqual({ ok: true, status: 200, messageName: "projects/sidekick-test/messages/0:1" });
    expect(calls[0]?.url).toBe("https://fcm.googleapis.com/v1/projects/sidekick-test/messages:send");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer ya29.token");
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ message });
  });

  it("reads Google's error code for a token that is gone", async () => {
    const { fetchImpl } = fakeFetch([
      {
        status: 404,
        body: {
          error: {
            code: 404,
            status: "NOT_FOUND",
            details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }],
          },
        },
      },
    ]);
    const result = await sendFcmMessage({ account: ACCOUNT, accessToken: "ya29.token", message, fetchImpl });
    expect(result).toEqual({ ok: false, status: 404, reason: "UNREGISTERED" });
    expect(isFcmTokenGone(result)).toBe(true);
  });

  it.each([
    [{ status: 404, reason: "NOT_FOUND" }, true],
    [{ status: 200, reason: "UNREGISTERED" }, true],
    [{ status: 429, reason: "QUOTA_EXCEEDED" }, false],
    [{ status: 400, reason: "INVALID_ARGUMENT" }, false],
    [{ status: 401, reason: "UNAUTHENTICATED" }, false],
    [{ status: 503, reason: "UNAVAILABLE" }, false],
  ])("%j says the token is gone: %s", (result, gone) => {
    expect(isFcmTokenGone(result)).toBe(gone);
  });

  it("keeps the status of an answer that is not JSON", async () => {
    const fetchImpl = (async () => new Response("<html>bad gateway</html>", { status: 502 })) as typeof fetch;
    expect(await sendFcmMessage({ account: ACCOUNT, accessToken: "ya29.token", message, fetchImpl })).toEqual({
      ok: false,
      status: 502,
      reason: undefined,
    });
  });
});
