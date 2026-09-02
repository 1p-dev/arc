// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// Flow build artifacts: validating a portable artifact spec from an untrusted
// archive, and restoring the executable bits an archive cannot carry.

import { chmodSync, existsSync, lstatSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertUnder } from "./apply-fs.js";
import type { FlowArtifactSpec } from "../flowdown/builds/artifact-spec.js";

export function parsePortableArtifactExecutableFiles(
  artifact: Record<string, unknown>,
): string[] | null {
  const version = artifact.integrityVersion;
  if (version == null) return null;
  if (version !== 2) {
    throw new Error(`unsupported Flowdown artifact integrity version: ${String(version)}`);
  }
  if (!Array.isArray(artifact.executableFiles) || artifact.executableFiles.length > 4_096) {
    throw new Error(
      "Flowdown v2 artifact executableFiles must be an array with at most 4096 entries",
    );
  }

  const seen = new Set<string>();
  const files: string[] = [];
  for (const value of artifact.executableFiles) {
    if (
      typeof value !== "string"
      || !value
      || value !== value.trim()
      || value.includes("\\")
      || value.includes("\0")
      || /^[a-z]:/iu.test(value)
    ) {
      throw new Error("Flowdown artifact executableFiles contains an invalid portable path");
    }
    const segments = value.split("/");
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
      throw new Error(`Flowdown artifact executable path is not canonical: ${value}`);
    }
    if (seen.has(value)) {
      throw new Error(`Flowdown artifact executable path is duplicated: ${value}`);
    }
    seen.add(value);
    files.push(value);
  }
  files.sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
  return files;
}

export function validateImportedFlowArtifactSpec(
  artifact: Record<string, unknown>,
): string[] | null {
  if (typeof artifact.command !== "string" || !artifact.command.trim()) {
    throw new Error("imported Flowdown artifact.command is required");
  }
  if (
    artifact.args != null
    && (!Array.isArray(artifact.args) || artifact.args.some((arg) => typeof arg !== "string"))
  ) {
    throw new Error("imported Flowdown artifact.args must be an array of strings");
  }
  if (artifact.cwd != null && typeof artifact.cwd !== "string") {
    throw new Error("imported Flowdown artifact.cwd must be a string");
  }
  if (
    artifact.env != null
    && (
      typeof artifact.env !== "object"
      || Array.isArray(artifact.env)
      || Object.values(artifact.env).some((value) => typeof value !== "string")
    )
  ) {
    throw new Error("imported Flowdown artifact.env must be an object of string values");
  }
  if (
    artifact.acceptanceConfigPath != null
    && typeof artifact.acceptanceConfigPath !== "string"
  ) {
    throw new Error("imported Flowdown artifact.acceptanceConfigPath must be a string");
  }
  if (
    artifact.integrityHash != null
    && (typeof artifact.integrityHash !== "string"
      || !/^[a-f0-9]{64}$/u.test(artifact.integrityHash))
  ) {
    throw new Error("imported Flowdown artifact.integrityHash must be a SHA-256 digest");
  }
  if (artifact.integrityVersion != null && artifact.integrityVersion !== 2) {
    throw new Error("imported Flowdown artifact.integrityVersion must be 2");
  }
  if (artifact.integrityVersion == null && artifact.executableFiles != null) {
    throw new Error("imported Flowdown artifact.executableFiles requires integrityVersion 2");
  }
  return parsePortableArtifactExecutableFiles(artifact);
}

export function restorePortableArtifactExecutableFiles(
  artifactDir: string,
  files: readonly string[],
): void {
  for (const relativePath of files) {
    const filePath = assertUnder(artifactDir, relativePath);
    const file = lstatSync(filePath);
    if (!file.isFile() || file.isSymbolicLink()) {
      throw new Error(
        `Flowdown artifact executable path is not a regular file: ${relativePath}`,
      );
    }
    if (process.platform !== "win32") {
      chmodSync(filePath, file.mode | 0o111);
    }
  }
}

export function restoreLegacyArtifactCommandExecutable(
  artifactDir: string,
  artifact: Record<string, unknown>,
): void {
  if (process.platform === "win32" || typeof artifact.command !== "string") return;
  const command = artifact.command.trim();
  if (!command) return;
  const pathLike = command.startsWith(".") || command.includes("/") || command.includes("\\");
  if (!pathLike && !isAbsolute(command)) return;
  const commandPath = isAbsolute(command) ? resolve(command) : resolve(artifactDir, command);
  const relativeCommand = relative(resolve(artifactDir), commandPath);
  if (
    !relativeCommand
    || relativeCommand === ".."
    || relativeCommand.startsWith(`..${sep}`)
    || isAbsolute(relativeCommand)
  ) return;
  const file = lstatSync(commandPath);
  if (!file.isFile() || file.isSymbolicLink()) return;
  chmodSync(commandPath, file.mode | 0o111);
}

