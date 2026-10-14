import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 19792;
const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 2;
const DEFAULT_AVAILABILITY_DELAY_MS = 200;
const MAX_FORM_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_RECENT_AVAILABILITY = 100;

function requiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value || value.length > 4096 || /[\r\n\0]/u.test(value)) {
    throw new Error(`${name} is required and must be a single non-empty value`);
  }
  return value;
}

function integerEnvironment(name, fallback, minimum, maximum) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[0-9]+$/u.test(raw)) {
    throw new Error(`${name} must be an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function configuredRedirectUri() {
  const value = requiredEnvironment("OAUTH_REDIRECT_URI");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("OAUTH_REDIRECT_URI must be an absolute HTTP or HTTPS URL");
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error("OAUTH_REDIRECT_URI must be an absolute HTTP or HTTPS URL");
  }
  return parsed.toString();
}

const configuration = Object.freeze({
  host: process.env.HOST?.trim() || DEFAULT_HOST,
  port: integerEnvironment("PORT", DEFAULT_PORT, 1, 65_535),
  clientId: process.env.OAUTH_CLIENT_ID?.trim() || "player-one-e2e-client",
  clientSecret: requiredEnvironment("OAUTH_CLIENT_SECRET"), // secret-scan-ok: runtime environment
  redirectUri: configuredRedirectUri(),
  accessTokenTtlSeconds: integerEnvironment(
    "ACCESS_TOKEN_TTL_SECONDS",
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
    1,
    300,
  ),
  availabilityDelayMs: integerEnvironment(
    "AVAILABILITY_DELAY_MS",
    DEFAULT_AVAILABILITY_DELAY_MS,
    1,
    30_000,
  ),
});

if (
  !configuration.host ||
  configuration.host.length > 255 ||
  /[\r\n\0]/u.test(configuration.host) ||
  !/^[A-Za-z0-9._:-]+$/u.test(configuration.clientId) ||
  configuration.clientId.length > 200
) {
  throw new Error("HOST or OAUTH_CLIENT_ID is invalid");
}

const authorizationCodes = new Map();
const refreshTokens = new Map();
const accessTokens = new Map();

function freshCounters() {
  return {
    oauth: {
      authorize: { requests: 0, succeeded: 0, failed: 0 },
      token: {
        requests: 0,
        authorizationCode: 0,
        refresh: 0,
        failed: 0,
        accessIssued: 0,
        refreshIssued: 0,
      },
    },
    availability: {
      requests: 0,
      active: 0,
      peakActive: 0,
      completed: 0,
      completionSequence: 0,
      recent: [],
    },
    appointments: {
      requests: 0,
      completed: 0,
    },
    nextAccessGeneration: 1,
  };
}

let counters = freshCounters();

function opaqueValue(prefix) {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  try {
    return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
  } finally {
    leftBuffer.fill(0);
    rightBuffer.fill(0);
  }
}

function responseJson(response, statusCode, body, headers = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  response.end(payload);
}

function oauthError(response, statusCode, error, description) {
  responseJson(response, statusCode, {
    error,
    ...(description ? { error_description: description } : {}),
  });
}

async function readForm(request) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    throw new Error("unsupported_content_type");
  }
  return await new Promise((resolve, reject) => {
    let body = "";
    let bytes = 0;
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_FORM_BYTES) {
        reject(new Error("form_too_large"));
        request.destroy();
        return;
      }
      body += chunk;
    });
    request.on("end", () => resolve(new URLSearchParams(body)));
    request.on("error", reject);
  });
}

async function readJsonObject(request) {
  const contentType = request.headers["content-type"] ?? "";
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new Error("unsupported_media_type");
  }
  return await new Promise((resolve, reject) => {
    let body = "";
    let bytes = 0;
    let tooLarge = false;
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_JSON_BYTES) {
        tooLarge = true;
        body = "";
        return;
      }
      if (!tooLarge) body += chunk;
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(new Error("request_too_large"));
        return;
      }
      try {
        const parsed = JSON.parse(body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("invalid_json");
        }
        resolve(parsed);
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    request.on("error", reject);
  });
}

function normalizedScope(raw) {
  if (!raw) return "";
  if (raw.length > 2048 || /[\r\n\0]/u.test(raw)) return undefined;
  const scopes = [...new Set(raw.trim().split(/\s+/u).filter(Boolean))];
  if (
    scopes.length > 32 ||
    scopes.some((scope) => scope.length > 256 || !/^[\x21-\x7e]+$/u.test(scope))
  ) {
    return undefined;
  }
  return scopes.sort().join(" ");
}

function pruneExpired(now = Date.now()) {
  for (const [code, record] of authorizationCodes) {
    if (record.expiresAt <= now) authorizationCodes.delete(code);
  }
  for (const [token, record] of accessTokens) {
    if (record.expiresAt <= now) accessTokens.delete(token);
  }
}

function issueAccessToken(scope) {
  const token = opaqueValue("access"); // secret-scan-ok: generated test token
  const generation = counters.nextAccessGeneration++;
  const expiresAt = Date.now() + configuration.accessTokenTtlSeconds * 1000;
  accessTokens.set(token, { generation, expiresAt, scope });
  counters.oauth.token.accessIssued += 1;
  return { token, generation, expiresAt };
}

function issueRefreshToken(scope) {
  const token = opaqueValue("refresh"); // secret-scan-ok: generated test token
  refreshTokens.set(token, { scope, issuedAt: Date.now() });
  counters.oauth.token.refreshIssued += 1;
  return token;
}

function validateClient(form) {
  return (
    form.get("client_id") === configuration.clientId &&
    safeEqual(form.get("client_secret") ?? "", configuration.clientSecret)
  );
}

function handleAuthorize(request, response, url) {
  counters.oauth.authorize.requests += 1;
  const responseType = url.searchParams.get("response_type");
  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  const state = url.searchParams.get("state");
  const scope = normalizedScope(url.searchParams.get("scope") ?? "");
  if (
    responseType !== "code" ||
    clientId !== configuration.clientId ||
    redirectUri !== configuration.redirectUri ||
    !state ||
    state.length > 1024 ||
    /[\r\n\0]/u.test(state) ||
    scope === undefined
  ) {
    counters.oauth.authorize.failed += 1;
    oauthError(response, 400, "invalid_request", "The authorization request is invalid.");
    return;
  }

  const code = opaqueValue("code");
  authorizationCodes.set(code, {
    clientId,
    redirectUri,
    scope,
    expiresAt: Date.now() + 60_000,
  });
  counters.oauth.authorize.succeeded += 1;

  const destination = new URL(configuration.redirectUri);
  destination.searchParams.set("code", code);
  destination.searchParams.set("state", state);
  response.writeHead(302, {
    "cache-control": "no-store",
    location: destination.toString(),
  });
  response.end();
}

async function handleToken(request, response) {
  counters.oauth.token.requests += 1;
  let form;
  try {
    form = await readForm(request);
  } catch {
    counters.oauth.token.failed += 1;
    oauthError(response, 400, "invalid_request", "The token request is invalid.");
    return;
  }
  if (!validateClient(form)) {
    counters.oauth.token.failed += 1;
    oauthError(response, 401, "invalid_client", "Client authentication failed.");
    return;
  }

  pruneExpired();
  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") {
    counters.oauth.token.authorizationCode += 1;
    const code = form.get("code") ?? "";
    const record = authorizationCodes.get(code);
    authorizationCodes.delete(code);
    if (
      !record ||
      record.expiresAt <= Date.now() ||
      record.clientId !== configuration.clientId ||
      form.get("redirect_uri") !== record.redirectUri
    ) {
      counters.oauth.token.failed += 1;
      oauthError(response, 400, "invalid_grant", "The authorization code is invalid.");
      return;
    }
    const access = issueAccessToken(record.scope);
    const refreshToken = issueRefreshToken(record.scope); // secret-scan-ok: generated test token
    responseJson(response, 200, {
      access_token: access.token, // secret-scan-ok: generated test token
      refresh_token: refreshToken, // secret-scan-ok: generated test token
      token_type: "Bearer",
      expires_in: configuration.accessTokenTtlSeconds,
      scope: record.scope,
    });
    return;
  }

  if (grantType === "refresh_token") {
    counters.oauth.token.refresh += 1;
    const record = refreshTokens.get(form.get("refresh_token") ?? "");
    if (!record) {
      counters.oauth.token.failed += 1;
      oauthError(response, 400, "invalid_grant", "The refresh token is invalid.");
      return;
    }
    const access = issueAccessToken(record.scope);
    responseJson(response, 200, {
      access_token: access.token, // secret-scan-ok: generated test token
      token_type: "Bearer",
      expires_in: configuration.accessTokenTtlSeconds,
      scope: record.scope,
    });
    return;
  }

  counters.oauth.token.failed += 1;
  oauthError(response, 400, "unsupported_grant_type", "The grant type is not supported.");
}

async function handleRevoke(request, response) {
  let form;
  try {
    form = await readForm(request);
  } catch {
    oauthError(response, 400, "invalid_request", "The revocation request is invalid.");
    return;
  }

  const token = form.get("token");
  if (!token || token.length > 4096 || /[\s\r\n\0]/u.test(token)) {
    oauthError(response, 400, "invalid_request", "The revocation request is invalid.");
    return;
  }

  refreshTokens.delete(token);
  response.writeHead(200, {
    "cache-control": "no-store",
    "content-length": 0,
  });
  response.end();
}

function bearerRecord(request) {
  pruneExpired();
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return undefined;
  const token = header.slice("Bearer ".length); // secret-scan-ok: runtime request credential
  if (!token || /[\s\r\n\0]/u.test(token)) return undefined;
  return accessTokens.get(token);
}

function hasScope(record, scope) {
  return record.scope.split(/\s+/u).includes(scope);
}

function safeCorrelation(request, url) {
  const header = request.headers["x-player-one-test-correlation"];
  const value =
    (typeof header === "string" ? header : undefined) ??
    url.searchParams.get("correlation") ??
    undefined;
  if (!value || value.length > 128 || !/^[A-Za-z0-9_.:-]+$/u.test(value)) return undefined;
  return value;
}

async function handleAvailability(request, response, url) {
  const token = bearerRecord(request); // secret-scan-ok: runtime request credential
  if (!token) {
    responseJson(
      response,
      401,
      { error: "invalid_token" },
      { "www-authenticate": 'Bearer error="invalid_token"' },
    );
    return;
  }

  const availability = counters.availability;
  const arrivalSequence = ++availability.requests;
  availability.active += 1;
  availability.peakActive = Math.max(availability.peakActive, availability.active);
  const event = {
    arrivalSequence,
    activeAtStart: availability.active,
    tokenGeneration: token.generation,
    startedAt: new Date().toISOString(),
    ...(safeCorrelation(request, url) ? { correlation: safeCorrelation(request, url) } : {}),
  };
  availability.recent.push(event);
  if (availability.recent.length > MAX_RECENT_AVAILABILITY) {
    availability.recent.splice(0, availability.recent.length - MAX_RECENT_AVAILABILITY);
  }

  await new Promise((resolve) => setTimeout(resolve, configuration.availabilityDelayMs));
  availability.active -= 1;
  availability.completed += 1;
  event.completionSequence = ++availability.completionSequence;
  event.completedAt = new Date().toISOString();
  event.responseWritten = !response.destroyed;

  if (!response.destroyed) {
    responseJson(response, 200, {
      ok: true,
      sequence: arrivalSequence,
      tokenGeneration: token.generation,
      slots: [
        { id: "slot-morning", startsAt: "2030-01-02T09:00:00Z" },
        { id: "slot-afternoon", startsAt: "2030-01-02T14:00:00Z" },
      ],
    });
  }
}

async function handleAppointment(request, response) {
  const appointments = counters.appointments;
  appointments.requests += 1;
  const token = bearerRecord(request); // secret-scan-ok: runtime request credential
  if (!token) {
    responseJson(
      response,
      401,
      { error: "invalid_token" },
      { "www-authenticate": 'Bearer error="invalid_token"' },
    );
    return;
  }
  if (!hasScope(token, "scheduler.write")) {
    responseJson(
      response,
      403,
      { error: "insufficient_scope" },
      {
        "www-authenticate": 'Bearer error="insufficient_scope", scope="scheduler.write"',
      },
    );
    return;
  }

  try {
    await readJsonObject(request);
  } catch (error) {
    const code = error instanceof Error ? error.message : "invalid_json";
    if (code === "unsupported_media_type") {
      responseJson(response, 415, { error: "unsupported_media_type" });
      return;
    }
    if (code === "request_too_large") {
      responseJson(response, 413, { error: "request_too_large" });
      return;
    }
    responseJson(response, 400, { error: "invalid_json" });
    return;
  }

  appointments.completed += 1;
  responseJson(response, 201, {
    ok: true,
    appointment: {
      id: "appointment-disposable",
      status: "confirmed",
      startsAt: "2030-01-02T09:00:00Z",
      endsAt: "2030-01-02T09:30:00Z",
    },
  });
}

function redactedState(url) {
  pruneExpired();
  const correlation = url.searchParams.get("correlation");
  const recent =
    correlation && /^[A-Za-z0-9_.:-]{1,128}$/u.test(correlation)
      ? counters.availability.recent.filter((entry) => entry.correlation === correlation)
      : counters.availability.recent;
  return {
    ok: true,
    configuration: {
      accessTokenTtlSeconds: configuration.accessTokenTtlSeconds,
      availabilityDelayMs: configuration.availabilityDelayMs,
    },
    oauth: {
      authorize: { ...counters.oauth.authorize },
      token: { ...counters.oauth.token },
      liveAuthorizationCodes: authorizationCodes.size,
      liveAccessTokens: accessTokens.size, // secret-scan-ok: count only
      liveRefreshTokens: refreshTokens.size, // secret-scan-ok: count only
    },
    api: {
      availability: {
        requests: counters.availability.requests,
        active: counters.availability.active,
        peakActive: counters.availability.peakActive,
        completed: counters.availability.completed,
        recent: recent.map((entry) => ({ ...entry })),
      },
      appointments: {
        requests: counters.appointments.requests,
        completed: counters.appointments.completed,
      },
    },
  };
}

function resetState() {
  authorizationCodes.clear();
  refreshTokens.clear();
  accessTokens.clear();
  counters = freshCounters();
}

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/health") {
      responseJson(response, 200, { ok: true, service: "oauth-connection-receiver" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/oauth/authorize") {
      handleAuthorize(request, response, url);
      return;
    }
    if (request.method === "POST" && url.pathname === "/oauth/token") {
      await handleToken(request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/oauth/revoke") {
      await handleRevoke(request, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/v1/availability") {
      await handleAvailability(request, response, url);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/appointments") {
      await handleAppointment(request, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/control/state") {
      responseJson(response, 200, redactedState(url));
      return;
    }
    if (request.method === "DELETE" && url.pathname === "/control/state") {
      resetState();
      responseJson(response, 200, { ok: true, reset: true });
      return;
    }
    responseJson(response, 404, { error: "not_found" });
  })().catch(() => {
    if (!response.headersSent) responseJson(response, 500, { error: "receiver_failure" });
    else if (!response.writableEnded) response.end();
  });
});

server.listen(configuration.port, configuration.host, () => {
  console.info(
    `[oauth-connection-receiver] listening on ${configuration.host}:${configuration.port}`,
  );
});

function stop(signal) {
  server.close(() => {
    console.info(`[oauth-connection-receiver] stopped after ${signal}`);
    process.exitCode = 0;
  });
}

process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));
