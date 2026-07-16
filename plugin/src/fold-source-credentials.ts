import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";

import { statePath } from "./openclaw-paths.js";

type FoldSourceCredentialFile = {
  version: 1;
  credentials: Record<string, string>; // secret-scan-ok: values are stored in the private credential file
};

const EMPTY_STORE: FoldSourceCredentialFile = {
  version: 1,
  credentials: {},
};

let mutationQueue: Promise<void> = Promise.resolve();

function credentialFile(): string {
  return statePath("credentials", "fold-sources.json");
}

function validateSourceId(sourceId: string): string {
  const value = sourceId.trim();
  if (!value || value.length > 256 || value.includes("\0")) {
    throw new Error("invalid_fold_source_id");
  }
  return value;
}

async function readStore(): Promise<FoldSourceCredentialFile> {
  try {
    const parsed = JSON.parse(await readFile(credentialFile(), "utf8")) as Partial<FoldSourceCredentialFile>;
    if (
      parsed.version !== 1 ||
      !parsed.credentials ||
      typeof parsed.credentials !== "object" ||
      Array.isArray(parsed.credentials) ||
      Object.values(parsed.credentials).some((value) => typeof value !== "string")
    ) {
      throw new Error("fold_source_credentials_invalid");
    }
    return { version: 1, credentials: { ...parsed.credentials } };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ...EMPTY_STORE, credentials: {} };
    }
    throw error;
  }
}

async function writeStore(store: FoldSourceCredentialFile): Promise<void> {
  const destination = credentialFile();
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(store, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, destination);
}

async function mutateStore<T>(operation: (store: FoldSourceCredentialFile) => Promise<T> | T): Promise<T> {
  let release!: () => void;
  const previous = mutationQueue;
  mutationQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const store = await readStore();
    const result = await operation(store);
    await writeStore(store);
    return result;
  } finally {
    release();
  }
}

export async function hasFoldSourceCredential(sourceId: string): Promise<boolean> {
  const id = validateSourceId(sourceId);
  return typeof (await readStore()).credentials[id] === "string";
}

/** Read credential presence for a page of sources with one file read. */
export async function listFoldSourceCredentialIds(
  sourceIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const ids = sourceIds.map(validateSourceId);
  if (ids.length === 0) return new Set();
  const credentials = (await readStore()).credentials;
  return new Set(ids.filter((id) => typeof credentials[id] === "string"));
}

export async function readFoldSourceCredential(sourceId: string): Promise<string | null> {
  const id = validateSourceId(sourceId);
  return (await readStore()).credentials[id] ?? null;
}

export async function setFoldSourceCredential(sourceId: string, apiKey: string): Promise<void> {
  const id = validateSourceId(sourceId);
  const value = apiKey.trim();
  if (!value) throw new Error("fold_source_api_key_required");
  await mutateStore((store) => {
    store.credentials[id] = value;
  });
}

export async function deleteFoldSourceCredential(sourceId: string): Promise<boolean> {
  const id = validateSourceId(sourceId);
  let removed = false;
  await mutateStore((store) => {
    removed = Object.hasOwn(store.credentials, id);
    delete store.credentials[id];
  });
  return removed;
}
