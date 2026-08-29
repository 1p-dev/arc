#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { withSortedPluginSdkExports } from "./lib/plugin-sdk-entries.mjs";

const checkOnly = process.argv.includes("--check");
const packageJsonPath = path.join(process.cwd(), "package.json");
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
const currentExports = packageJson.exports ?? {};
const nextExports = withSortedPluginSdkExports(currentExports);

const nextExportsJson = JSON.stringify(nextExports);
const currentExportsJson = JSON.stringify(currentExports);
if (checkOnly) {
  if (currentExportsJson !== nextExportsJson) {
    console.error("plugin-sdk exports out of sync. Run `pnpm plugin-sdk:sync-exports`.");
    process.exit(1);
  }
  console.log("plugin-sdk exports synced.");
  process.exit(0);
}

packageJson.exports = nextExports;
fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, "utf8");
