import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import {
  resolveZaiBaseUrl,
  ZAI_CN_BASE_URL,
  ZAI_CODING_CN_BASE_URL,
  ZAI_CODING_GLOBAL_BASE_URL,
  ZAI_GLOBAL_BASE_URL,
  zaiDefaultModelRef,
} from "./model-definitions.js";

describe("zai model definitions", () => {
  it("defaults to the catalogue's recommended Z.AI row", () => {
    expect(zaiDefaultModelRef()).toBe(realCatalogue.recommended("zai").ref);
  });

  it("maps each endpoint to its base URL, the global one by default", () => {
    expect(resolveZaiBaseUrl("global")).toBe(ZAI_GLOBAL_BASE_URL);
    expect(resolveZaiBaseUrl("cn")).toBe(ZAI_CN_BASE_URL);
    expect(resolveZaiBaseUrl("coding-global")).toBe(ZAI_CODING_GLOBAL_BASE_URL);
    expect(resolveZaiBaseUrl("coding-cn")).toBe(ZAI_CODING_CN_BASE_URL);
    expect(resolveZaiBaseUrl()).toBe(ZAI_GLOBAL_BASE_URL);
  });
});
