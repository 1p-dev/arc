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

const baseVersion = readPackageVersion();
const commit = resolveCommit();
const builtAt = new Date().toISOString();

// G1 fork: append +<minutes since base release date> to -mod versions for unique build IDs.
// Example: 2026.3.23-mod -> 2026.3.23-mod+1440 (1440 minutes after 2026-03-23 00:00 UTC).
// Strips any existing +NNN suffix first to prevent stacking (e.g. -mod+100+200).
const resolveModVersion = (base: string | null): string | null => {
  if (!base || !base.includes("-mod")) {
    return base;
  }
  // Strip any existing +NNN suffix(es)
  const clean = base.replace(/(\+\d+)+$/, "");
  // Extract the date from the version: YYYY.M.DD-mod -> YYYY-0M-DD
  const dateMatch = clean.match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})-mod$/);
  if (!dateMatch) {
    return clean;
  }
  const [, year, month, day] = dateMatch;
  const epoch = new Date(
    `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}T00:00:00Z`,
  ).getTime();
  const minutes = Math.floor((Date.now() - epoch) / 60_000);
  return `${clean}+${minutes}`;
};

const version = resolveModVersion(baseVersion) ?? baseVersion;

const buildInfo = {
  version,
  commit,
  builtAt,
};

fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, "build-info.json"), `${JSON.stringify(buildInfo, null, 2)}\n`);

// Stamp the computed version into package.json so version.ts picks it up
// (version.ts reads package.json before build-info.json).
//
// Only stamp inside Docker/CI builds -- not on dev machines. Otherwise every
// local `pnpm build` rewrites the checked-in package.json with a fresh +NNN
// suffix, creating noisy diffs that get accidentally committed. Inside Docker
// the file is ephemeral (scoped to the image layer), so stamping is safe.
const insideDocker =
  fs.existsSync("/.dockerenv") ||
  process.env.CI === "true" ||
  process.env.OPENCLAW_STAMP_VERSION === "1";
if (insideDocker && version && version !== baseVersion) {
  try {
    const raw = fs.readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(raw);
    pkg.version = version;
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  } catch {
    // Best-effort: build continues even if package.json stamp fails.
  }
}
