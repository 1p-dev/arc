/**
 * Keyless endpoint location on `onboard.status`: a keyless config or store row carries `"this machine"` for a
 * loopback address, the host name alone elsewhere, and nothing when no valid http(s) address is known or the row
 * runs on the host's own Google Cloud credentials. Separate from `baseUrl` (routers only), so it never opens the
 * router address section or sends a URL, path, port, or credential.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { checkOnboardStatus, displayableEndpointLocation } from "./onboard-status.js";

const ROUTER_KEY = "inert-router-client-key"; // secret-scan-ok: inert fixture
const CUSTOM_KEY = "inert-custom-endpoint-key"; // secret-scan-ok: inert fixture

describe("displayableEndpointLocation", () => {
  it('returns "this machine" for loopback addresses and drops credentials, ports, paths, queries and fragments', () => {
    expect(displayableEndpointLocation("http://127.0.0.1:11434/v1")).toBe("this machine");
    expect(displayableEndpointLocation("http://127.0.1.1:8080/v1")).toBe("this machine");
    expect(displayableEndpointLocation("http://localhost:8080/v1")).toBe("this machine");
    expect(displayableEndpointLocation("http://localhost.:8080/v1")).toBe("this machine");
    expect(displayableEndpointLocation("http://0.0.0.0:11434")).toBe("this machine");
    expect(displayableEndpointLocation("http://[::1]:11434/v1")).toBe("this machine");
    expect(displayableEndpointLocation("http://[::ffff:127.0.0.1]:11434/v1")).toBe("this machine");
    expect(
      displayableEndpointLocation("https://ops:hunter2@127.0.0.1:8443/secret/v1?key=abc#frag"), // secret-scan-ok: inert fixture
    ).toBe("this machine");
  });

  it("returns the host name alone for remote http(s) addresses, stripping userinfo, ports, paths, queries and fragments", () => {
    expect(displayableEndpointLocation("https://llm.example.com/v1")).toBe("llm.example.com");
    expect(displayableEndpointLocation("https://LLM.EXAMPLE.COM:8443/team/v1?key=abc#frag")).toBe("llm.example.com");
    expect(displayableEndpointLocation("http://10.0.0.5:11434/v1")).toBe("10.0.0.5");
    expect(displayableEndpointLocation("http://[2001:db8::1]:8080/v1")).toBe("[2001:db8::1]");
    expect(
      displayableEndpointLocation("https://ops:hunter2@llm.example.com:8443/secret-token/v1?token=abc#frag"), // secret-scan-ok: inert fixture
    ).toBe("llm.example.com");
    expect(displayableEndpointLocation("https://user@llm.example.com/v1")).toBe("llm.example.com");
    // Lookalike hostnames are remote hosts, never "this machine".
    expect(displayableEndpointLocation("http://localhost.example.com:8080/v1")).toBe("localhost.example.com");
    expect(displayableEndpointLocation("http://127.0.0.1.example.com/v1")).toBe("127.0.0.1.example.com");
  });

  it("returns undefined for named ports, non-http(s) schemes, or invalid/empty values", () => {
    expect(displayableEndpointLocation("https://llm.example.com:my-secret/v1")).toBeUndefined();
    expect(displayableEndpointLocation("https://user:secret/v1")).toBeUndefined();
    expect(displayableEndpointLocation("llm.example.com:secret/v1")).toBeUndefined();
    expect(displayableEndpointLocation("file:///etc/passwd")).toBeUndefined();
    expect(displayableEndpointLocation("javascript:alert(1)")).toBeUndefined();
    expect(displayableEndpointLocation("not a url")).toBeUndefined();
    expect(displayableEndpointLocation("")).toBeUndefined();
    expect(displayableEndpointLocation(undefined)).toBeUndefined();
  });
});

describe("onboard.status: keyless endpointLocation", () => {
  let tmpDir: string;
  let stateDir: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-endpoint-location-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf-8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    const authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles: {} }), "utf-8");
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeConfig = (obj: unknown) => fs.writeFileSync(configPath, JSON.stringify(obj, null, 2), "utf-8");
  const rowOf = (id: string) => checkOnboardStatus(stateDir).providers.find((row) => row.id === id);

  it('sets endpointLocation to "this machine" for a loopback keyless endpoint, on and off alike, without baseUrl', () => {
    writeConfig({
      models: {
        providers: {
          "local-llm": {
            baseUrl: "http://127.0.0.1:8080/v1",
            api: "openai-completions",
            models: [{ id: "local-model" }],
          },
        },
      },
    });

    const whenOn = rowOf("local-llm:config");
    expect(whenOn?.keyless).toBe(true);
    expect(whenOn?.providerSwitchedOff).toBe(false);
    expect(whenOn?.endpointLocation).toBe("this machine");
    expect(whenOn).not.toHaveProperty("baseUrl");
    expect(whenOn).not.toHaveProperty("needsAddress");

    upsertProvider({ id: "local-llm", type: "openai_compat", enabled: false, discovery: false }, "seed");
    const whenOff = rowOf("local-llm:config");
    expect(whenOff?.providerSwitchedOff).toBe(true);
    expect(whenOff?.endpointLocation).toBe("this machine");
    expect(whenOff).not.toHaveProperty("baseUrl");
  });

  it("sets endpointLocation to the host name alone for a remote keyless endpoint and strips credentials, port and path", () => {
    upsertProvider(
      {
        id: "team-llm",
        type: "openai_compat",
        baseUrl: "https://ops:hunter2@llm.example.com:8443/secret-path/v1?token=abc#frag", // secret-scan-ok: inert fixture
        enabled: true,
        discovery: true,
      },
      "seed",
    );

    const row = rowOf("team-llm:config");
    expect(row?.keyless).toBe(true);
    expect(row?.endpointLocation).toBe("llm.example.com");
    expect(row).not.toHaveProperty("baseUrl");
    expect(row).not.toHaveProperty("needsAddress");
    expect(JSON.stringify(row)).not.toMatch(/https:\/\/|ops|hunter2|8443|secret-path|token=abc|frag/);
  });

  it("keeps a remote host name on a switched-off keyless provider defined in config", () => {
    writeConfig({
      models: {
        providers: {
          ollama: {
            baseUrl: "http://gpu-box.example.com:11434",
            api: "ollama",
            models: [{ id: "llama3.2" }],
          },
        },
      },
    });
    upsertProvider({ id: "ollama", type: "ollama", enabled: false, discovery: false }, "seed");

    const row = rowOf("ollama:config");
    expect(row?.keyless).toBe(true);
    expect(row?.providerSwitchedOff).toBe(true);
    expect(row?.endpointLocation).toBe("gpu-box.example.com");
    expect(row).not.toHaveProperty("baseUrl");
  });

  it("omits endpointLocation when no address is known or the address has a named port", () => {
    upsertProvider({ id: "no-address", type: "openai_compat", enabled: true, discovery: true }, "seed");
    upsertProvider(
      {
        id: "bad-port",
        type: "openai_compat",
        baseUrl: "https://llm.example.com:secret/v1",
        enabled: true,
        discovery: true,
      },
      "seed",
    );

    const noAddress = rowOf("no-address:config");
    expect(noAddress?.keyless).toBe(true);
    expect(noAddress).not.toHaveProperty("endpointLocation");
    expect(noAddress).not.toHaveProperty("baseUrl");

    const badPort = rowOf("bad-port:config");
    expect(badPort?.keyless).toBe(true);
    expect(badPort).not.toHaveProperty("endpointLocation");
    expect(badPort).not.toHaveProperty("baseUrl");
  });

  it("omits endpointLocation for host Google Cloud credentials even when a baseUrl is configured", () => {
    writeConfig({
      models: {
        providers: {
          "google-vertex": {
            baseUrl: "https://us-central1-aiplatform.googleapis.com/v1",
            models: [],
          },
        },
      },
    });
    const adcPath = path.join(tmpDir, "adc.json");
    fs.writeFileSync(adcPath, "{}\n", "utf-8");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", adcPath);
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture-project");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "europe-west4");

    const row = rowOf("google-vertex:config");
    expect(row?.keyless).toBe(true);
    expect(row).not.toHaveProperty("endpointLocation");
    expect(row).not.toHaveProperty("baseUrl");
  });

  it("never sets endpointLocation on routers or keyed custom endpoints", () => {
    const authFile = path.join(resolvePlayerOneCanonicalAuthDir(), "auth-profiles.json");
    fs.writeFileSync(
      authFile,
      JSON.stringify({
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
          "team-keyed:default": { type: "api_key", provider: "team-keyed", key: CUSTOM_KEY },
        },
      }),
      "utf-8",
    );
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "https://router.example.com/v1", enabled: true, discovery: true },
      "seed",
    );
    upsertProvider(
      {
        id: "team-keyed",
        type: "openai_compat",
        baseUrl: "https://keyed.example.com/v1",
        enabled: true,
        discovery: true,
      },
      "seed",
    );

    const router = rowOf("cliproxy:default");
    expect(router?.baseUrl).toBe("https://router.example.com/v1");
    expect(router).not.toHaveProperty("endpointLocation");

    const keyed = rowOf("team-keyed:default");
    expect(keyed).not.toHaveProperty("endpointLocation");
    expect(keyed).not.toHaveProperty("baseUrl");
  });
});
