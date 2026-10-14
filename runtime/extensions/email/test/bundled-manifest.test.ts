import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GENERATED_BUNDLED_PLUGIN_METADATA } from "../../../src/plugins/bundled-plugin-metadata.generated.js";

// The channel ships as a bundled gateway extension. These rows pin the
// declarations the gateway reads at build and at boot: lose one of them and the
// channel is silently disabled (no manifest default), silently unregistered
// (no startup flag) or silently unresolvable at run time (a transport bundled
// or not staged). Behaviour is pinned elsewhere; this file pins the manifest.

const extensionRoot = path.resolve(import.meta.dirname, "..");
const gatewayRoot = path.resolve(extensionRoot, "..", "..");

function readJson(filePath: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, any>;
}

const packageJson = readJson(path.join(extensionRoot, "package.json"));
// Player One-authored: the email channel started life in this repository as the
// plugin-email-channel scaffold (2026-04-13), so it carries the Player One spelling.
const manifest = readJson(path.join(extensionRoot, "1p.plugin.json"));

describe("email bundled-extension declarations", () => {
  it("declares the email channel under its frozen id and leaves the entry to the generated metadata", () => {
    expect(manifest.id).toBe("email");
    expect(manifest.channels).toEqual(["email"]);
    expect(packageJson.name).toBe("@player-one/email");
    expect(packageJson.openclaw.extensions).toEqual(["./index.ts"]);
    expect(packageJson.openclaw.channel.id).toBe("email");
    // Siblings carry no `entry`: the generated bundled metadata owns the built
    // path, and a manifest entry would be a second owner of the same fact.
    expect(manifest.entry).toBeUndefined();
  });

  it("is enabled by default, so an allow-listed install with no entries record keeps the channel", () => {
    expect(manifest.enabledByDefault).toBe(true);
  });

  it("asks the gateway to register it at startup before any account exists", () => {
    // Without this the bundled channel stays lazy until configured, and a tenant
    // with no account loses the Email card and the channels.email hot-reload rule.
    expect(packageJson.openclaw.startup).toEqual({ registerChannelBeforeConfigured: true });
  });

  it("pins its transports exactly and stages them into dist at build time", () => {
    for (const name of ["imapflow", "mailparser", "nodemailer", "marked", "zod"]) {
      expect(packageJson.dependencies[name], name).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(packageJson.openclaw.bundle).toEqual({ stageRuntimeDependencies: true });
    // The staged install runs npm, which honours this override; mailparser
    // otherwise pulls its own older nodemailer beside the pinned one.
    expect(packageJson.overrides).toEqual({ nodemailer: "$nodemailer" });
  });

  it("keeps the transports out of every bundle so both build lanes resolve them from the staged node_modules", () => {
    const tsdownConfig = fs.readFileSync(path.join(gatewayRoot, "tsdown.config.ts"), "utf8");
    const neverBundle = tsdownConfig.match(/neverBundle:\s*\[([^\]]*)\]/u)?.[1] ?? "";
    for (const name of ["imapflow", "mailparser", "nodemailer"]) {
      expect(neverBundle, name).toContain(`"${name}"`);
    }
  });

  it("is carried by the generated bundled metadata with the same declarations", () => {
    const entry = GENERATED_BUNDLED_PLUGIN_METADATA.find((candidate) => candidate.dirName === "email");
    expect(entry?.idHint).toBe("email");
    expect(entry?.manifest).toMatchObject({
      id: "email",
      channels: ["email"],
      enabledByDefault: true,
    });
    expect(entry?.packageManifest?.channel?.id).toBe("email");
    expect(entry?.packageManifest?.startup).toEqual({ registerChannelBeforeConfigured: true });
  });
});
