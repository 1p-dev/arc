import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const version = readPackageVersion();
const commit = resolveCommit();
const builtAt = new Date().toISOString();

// The checked-in package.json version is the sentinel "0.0.0". The real
// version is stamped over package.json by the image build (the gateway
// Dockerfile rewrites it to "<tag>+<commit>" for CI releases, or
// "0.0.0-dev.<utc>+<commit>" for non-CI builds); bare-metal deploys stamp
// the staged package.json. build-info.json just records whatever version is
// present at build time, plus the commit and timestamp, as a fallback for
// version.ts (which reads package.json first).
const buildInfo = {
  version,
  commit,
  builtAt,
};

fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, "build-info.json"), `${JSON.stringify(buildInfo, null, 2)}\n`);
