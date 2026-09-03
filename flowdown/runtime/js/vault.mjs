const BINDINGS_ENV = "FLOWDOWN_VAULT_BINDINGS_JSON";
const MAX_TIMEOUT_MS = 120_000;

/**
 * Bridge-only Flowdown credential client. The names and expiry metadata are
 * informational; runtime memory remains the authority for every request.
 */
export class FlowdownVaultClient {
  constructor(options = {}) {
    this.bindings = parseBindings(options.bindings ?? parseJsonEnv(BINDINGS_ENV, {}));
    this.call = options.call ?? missingBridge;
    this.released = new Set();
  }

  static fromEnv(options = {}) {
    return new FlowdownVaultClient(options);
  }

  list() {
    return Object.entries(this.bindings).map(([name, binding]) => ({
      name,
      expiresAt: binding.expiresAt,
    }));
  }

  request(name, request) {
    return this.invoke("flow.runtime.credentials.request", name, request);
  }

  use(name, request) {
    return this.invoke("flow.runtime.credentials.use", name, request);
  }

  async release(name) {
    const key = this.requireBinding(name);
    const result = await this.call("flow.runtime.credentials.release", { binding: key });
    this.released.add(key);
    return result;
  }

  async invoke(method, name, request) {
    const key = this.requireBinding(name);
    return this.call(method, { binding: key, request: normaliseRequest(request) });
  }

  requireBinding(name) {
    const key = requiredString(name, "vault binding name");
    const binding = this.bindings[key];
    if (!binding) throw new Error(`vault binding is unavailable: ${key}`);
    if (this.released.has(key)) throw new Error(`vault binding has been released: ${key}`);
    if (binding.expiresAt <= Date.now()) throw new Error(`vault binding has expired: ${key}`);
    return key;
  }
}

function missingBridge() {
  throw new Error("Flowdown vault use requires the runtime bridge");
}

function parseBindings(value) {
  if (!isPlainObject(value)) throw new Error("Flowdown vault binding metadata is invalid");
  const result = {};
  for (const [name, descriptor] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(name) || !isPlainObject(descriptor)) {
      throw new Error("Flowdown vault binding metadata is invalid");
    }
    if ("capability" in descriptor || "capabilityPath" in descriptor || "bindingId" in descriptor) {
      throw new Error("Flowdown vault binding metadata must not contain authority");
    }
    const expiresAt = descriptor.expiresAt;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
      throw new Error("Flowdown vault binding expiry is invalid");
    }
    result[name] = { expiresAt };
  }
  return result;
}

function normaliseRequest(value) {
  if (!isPlainObject(value)) throw new Error("vault request must be an object");
  const url = requiredString(value.url, "vault request url");
  const method =
    value.method == null ? "GET" : requiredString(value.method, "vault HTTP method").toUpperCase();
  if (!/^[A-Z]+$/u.test(method)) throw new Error("vault HTTP method is invalid");
  const timeoutMs = value.timeoutMs == null ? undefined : Number(value.timeoutMs);
  if (
    timeoutMs != null &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new Error(`vault HTTP timeout must be between 1 and ${MAX_TIMEOUT_MS}ms`);
  }
  const headers = normaliseHeaders(value.headers);
  return {
    method,
    url,
    ...(headers ? { headers } : {}),
    ...(value.body === undefined ? {} : { body: value.body }),
    ...(timeoutMs == null ? {} : { timeoutMs }),
  };
}

function normaliseHeaders(value) {
  if (value == null) return undefined;
  const entries = Array.isArray(value)
    ? value
    : isPlainObject(value)
      ? Object.entries(value)
      : null;
  if (!entries) throw new Error("vault HTTP headers are invalid");
  const headers = {};
  for (const [name, headerValue] of entries) {
    if (
      typeof name !== "string" ||
      typeof headerValue !== "string" ||
      !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)
    ) {
      throw new Error("vault HTTP header is invalid");
    }
    if (/^(?:authorization|proxy-authorization|cookie)$/iu.test(name)) {
      throw new Error(`vault HTTP header is broker-owned: ${name}`);
    }
    headers[name] = headerValue;
  }
  return headers;
}

function parseJsonEnv(name, fallback) {
  const value = globalThis.process?.env?.[name];
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Flowdown vault binding metadata is invalid");
  }
}

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
