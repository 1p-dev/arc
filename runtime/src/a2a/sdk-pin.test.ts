import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Production SDK compatibility, pinned separately from the isolated fixture in
 * `planning/a2a-agent-sharing/sdk-proof/`.
 *
 * The proof has its own `node_modules` and its own lockfile, so it can pass
 * against a version this runtime does not have. These cases read the version
 * the RUNTIME resolves and the peer ranges it has to satisfy, so the two cannot
 * drift apart quietly.
 *
 * A failure here is not necessarily a defect: an SDK bump is allowed. It means
 * somebody has to re-read the auth hooks (`UserBuilder`, `ServerCallContext`,
 * `fetchImpl`) and the transport assumptions the proof recorded, then move the
 * pin deliberately.
 */

const require_ = createRequire(import.meta.url);

/**
 * A dependency's manifest, found by walking up from its resolved entry point.
 *
 * Not `require("<name>/package.json")`: a package with an `exports` map does
 * not have to expose its own manifest, and `@a2a-js/sdk` does not.
 */
function manifest(name: string): Record<string, unknown> {
  let directory = path.dirname(require_.resolve(name));
  for (let depth = 0; depth < 12; depth += 1) {
    const candidate = path.join(directory, "package.json");
    if (fs.existsSync(candidate)) {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as Record<string, unknown>;
      if (parsed.name === name) {
        return parsed;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  throw new Error(`could not find the package manifest for ${name}`);
}

/** Is `version` at least `floor`, comparing major.minor.patch numerically? */
function atLeast(version: string, floor: string): boolean {
  const left = version.split(".").map(Number);
  const right = floor.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) {
      return a > b;
    }
  }
  return true;
}

describe("the A2A SDK this runtime is built against", () => {
  it("resolves at the pinned version", () => {
    expect(manifest("@a2a-js/sdk").version).toBe("1.1.0");
  });

  it("needs only jose, and the resolved jose satisfies it", () => {
    const sdk = manifest("@a2a-js/sdk");
    expect(sdk.dependencies).toEqual({ jose: "^6.2.3" });
    const jose = manifest("jose").version as string;
    expect(jose.startsWith("6.")).toBe(true);
    expect(atLeast(jose, "6.2.3")).toBe(true);
  });

  it("accepts the express this runtime resolves", () => {
    const peers = manifest("@a2a-js/sdk").peerDependencies as Record<string, string>;
    expect(peers.express).toBe("^4.21.2 || ^5.1.0");
    const express = manifest("express").version as string;
    expect(express.startsWith("5.")).toBe(true);
    expect(atLeast(express, "5.1.0")).toBe(true);
  });

  it("keeps grpc and protobuf optional, so the JSON-RPC transport needs neither", () => {
    const meta = manifest("@a2a-js/sdk").peerDependenciesMeta as Record<string, { optional?: boolean }>;
    expect(meta["@grpc/grpc-js"]?.optional).toBe(true);
    expect(meta["@bufbuild/protobuf"]?.optional).toBe(true);
  });
});

describe("the signature library", () => {
  it("resolves at the pinned version with one dependency", () => {
    const hms = manifest("http-message-signatures");
    expect(hms.version).toBe("1.0.6");
    expect(hms.dependencies).toEqual({ "structured-headers": "^2.0.2" });
  });
});
