import { describe, expect, test } from "vitest";
import { getPlayerOneBuildInfo } from "../platform/build-info.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import { connectOk, installGatewayTestHooks, startServerWithClient } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

type HelloServer = {
  version?: unknown;
  connId?: unknown;
  commit?: unknown;
  builtAt?: unknown;
};

describe("hello-ok build identity", () => {
  // A client keeps one auth profile per gateway it connects to, and the profile
  // has to know which build that gateway is running *now*. The handshake is the
  // one moment every client type passes through, so the build identity rides
  // the hello document rather than needing a follow-up call.
  test("tells every connecting client the gateway's version, commit and build time", async () => {
    const started = await startServerWithClient("shared-operator-token");
    try {
      const hello = (await connectOk(started.ws, { device: null })) as unknown as { server: HelloServer };
      const expected = getPlayerOneBuildInfo();

      // `version` keeps its existing meaning: the runtime service version, which
      // deployments override with PLAYER_ONE_VERSION. It is not silently swapped for
      // the stamped build version.
      expect(hello.server.version).toBe(resolveRuntimeServiceVersion(process.env));
      expect(hello.server.commit).toBe(expected.commit);
      expect(hello.server.builtAt).toBe(expected.builtAt);

      // The profile stores these verbatim, so they must be usable strings even
      // on an unstamped source checkout (where they read "dev" and "unknown").
      expect(typeof hello.server.commit).toBe("string");
      expect((hello.server.commit as string).length).toBeGreaterThan(0);
      expect(typeof hello.server.builtAt).toBe("string");
      expect((hello.server.builtAt as string).length).toBeGreaterThan(0);

      // Additive only: the fields already on the wire are untouched.
      expect(typeof hello.server.connId).toBe("string");
    } finally {
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });
});
