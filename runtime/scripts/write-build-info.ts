import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBuildInfoVersion } from "../src/version.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");
const pkgPath = path.join(rootDir, "package.json");

const readPackageVersion = () => {
  try {
    const raw = fs.readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? null;
  } catch {
    return null;
  }
};

const resolveCommit = () => {
  const envCommit = process.env.GIT_COMMIT?.trim() || process.env.GIT_SHA?.trim();
  if (envCommit) {
    return envCommit;
  }
  try {
    return execSync("git rev-parse HEAD", {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
};

const version = resolveBuildInfoVersion({
  env: process.env,
  packageVersion: readPackageVersion(),
});
const commit = resolveCommit();
const builtAt = new Date().toISOString();

// The checked-in package.json version is the sentinel "0.0.0". The real version
// is stamped over it by whichever path is building: the image builds rewrite
// package.json BEFORE this runs ("<tag>" for CI releases, "0.0.0-dev.<utc>+<commit>"
// otherwise), and the bare-metal deploy, which stamps a STAGED copy this build
// never sees, passes the same value in PLAYER_ONE_BUILD_VERSION. Either way
// build-info.json records the version that will be deployed rather than the
// sentinel -- a 0.0.0 here now means a build nothing stamped. See
// resolveBuildInfoVersion in src/version.ts.
const buildInfo = {
  version,
  commit,
  builtAt,
};

fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, "build-info.json"), `${JSON.stringify(buildInfo, null, 2)}\n`);
