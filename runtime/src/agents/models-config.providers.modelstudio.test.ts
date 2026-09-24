import { describe, expect, it } from "vitest";
import { applyNativeStreamingUsageCompat, buildModelStudioProvider } from "./models-config.providers.js";

describe("Model Studio implicit provider", () => {
  // Streaming usage on DashScope is a fact of the host, so the modelstudio
  // extension sets it on every resolved model (applyDashScopeCompat, tested in
  // extensions/modelstudio/provider-catalog.test.ts). This core pass keeps only
  // the Moonshot half and leaves a Model Studio provider as it is.
  it("leaves Model Studio providers to their extension", () => {
    const provider = buildModelStudioProvider();
    const providers = applyNativeStreamingUsageCompat({ modelstudio: provider });
    expect(providers?.modelstudio).toBe(provider);
  });
});
