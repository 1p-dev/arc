import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The UI keeps a hand-written mirror of the gateway's RouteDroppedModel reason
 * union (ui/src/gateway/routing.ts). Each package's label maps are exhaustive
 * against its OWN union via Record<Reason, string>, so a missing label breaks
 * that package's type-check -- but nothing breaks when the gateway union gains
 * a member and the UI mirror is forgotten: the UI still compiles and renders
 * an undefined label at runtime. This is exactly the edit the #345 work made
 * (adding "provider_not_connected"), caught then only by remembering.
 *
 * The two packages have no import path between them, so this pins the rule by
 * parsing both union literals from source and comparing the sets. It reads
 * the type's structure, not prose: renaming members or reshaping the
 * surrounding file is fine as long as the reason union itself stays a string
 * literal union on both sides.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const gatewayFile = path.resolve(here, "router.ts");
const uiFile = path.resolve(here, "..", "..", "..", "..", "ui", "src", "gateway", "routing.ts");

function reasonUnion(filePath: string): string[] {
  const source = fs.readFileSync(filePath, "utf8");
  const typeBlock = source.match(
    /export type RouteDroppedModel = \{[\s\S]*?reason:([\s\S]*?);[\s\S]*?\}/u,
  );
  if (!typeBlock) {
    throw new Error(`No RouteDroppedModel reason union found in ${filePath}`);
  }
  const members = [...typeBlock[1].matchAll(/"([a-z_]+)"/gu)].map((m) => m[1]);
  if (members.length === 0) {
    throw new Error(`Empty reason union parsed from ${filePath}`);
  }
  return members.sort();
}

describe("RouteDroppedModel reason union mirror", () => {
  it("the UI mirror carries exactly the gateway's members", () => {
    expect(reasonUnion(uiFile)).toEqual(reasonUnion(gatewayFile));
  });
});
