import { randomUUID } from "crypto";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { FORM_PROVIDERS, isFormProvider } from "../orchestration/types.js";
import type { FormProvider, WorkspaceRemote } from "../orchestration/types.js";
import { makeRemoteName, rcloneRc } from "./sync.js";

export type FormField = {
  name: string;
  label: string;
  type: "text" | "password" | "url" | "select" | "number";
  required: boolean;
  placeholder?: string;
  options?: Array<{ value: string; label: string }>;
  defaultValue?: string;
};

type FormProviderDef = {
  displayName: string;
  rcloneType: string;
  fields: FormField[];
  buildParams: (values: Record<string, string>) => Record<string, unknown>;
};

/** Copy only non-empty values for the listed keys, so empty optionals drop out. */
function pickParams(values: Record<string, string>, keys: string[]): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const key of keys) {
    const value = values[key];
    if (value !== undefined && value !== "") {
      params[key] = value;
    }
  }
  return params;
}

export const FORM_PROVIDER_DEFS: Record<FormProvider, FormProviderDef> = {
  webdav: {
    displayName: "WebDAV",
    rcloneType: "webdav",
    fields: [
      {
        name: "url",
        label: "Server URL",
        type: "url",
        required: true,
        placeholder: "https://nas.example.com:5006/home",
      },
      {
        name: "vendor",
        label: "Vendor",
        type: "select",
        required: true,
        defaultValue: "other",
        options: [
          { value: "nextcloud", label: "Nextcloud" },
          { value: "owncloud", label: "ownCloud" },
          { value: "other", label: "Other / Synology / generic" },
        ],
      },
      { name: "user", label: "Username", type: "text", required: true },
      { name: "pass", label: "Password", type: "password", required: true },
    ],
    buildParams: (values) => pickParams(values, ["url", "vendor", "user", "pass"]),
  },
  s3: {
    displayName: "S3 storage",
    rcloneType: "s3",
    fields: [
      {
        name: "provider",
        label: "Provider",
        type: "select",
        required: true,
        defaultValue: "AWS",
        // Values are rclone's exact s3 provider identifiers.
        options: [
          { value: "AWS", label: "Amazon S3" },
          { value: "Cloudflare", label: "Cloudflare R2" },
          { value: "Minio", label: "MinIO" },
          { value: "Wasabi", label: "Wasabi" },
          { value: "Other", label: "Other S3-compatible" },
        ],
      },
      { name: "access_key_id", label: "Access key ID", type: "text", required: true },
      { name: "secret_access_key", label: "Secret access key", type: "password", required: true },
      {
        name: "endpoint",
        label: "Endpoint",
        type: "url",
        required: false,
        placeholder: "https://<account>.r2.cloudflarestorage.com — required for non-AWS",
      },
      { name: "region", label: "Region", type: "text", required: false, placeholder: "us-east-1" },
    ],
    buildParams: (values) =>
      pickParams(values, ["provider", "access_key_id", "secret_access_key", "endpoint", "region"]),
  },
  sftp: {
    displayName: "SFTP",
    rcloneType: "sftp",
    fields: [
      { name: "host", label: "Host", type: "text", required: true },
      { name: "port", label: "Port", type: "number", required: false, defaultValue: "22" },
      { name: "user", label: "Username", type: "text", required: true },
      { name: "pass", label: "Password", type: "password", required: true },
    ],
    buildParams: (values) => pickParams(values, ["host", "port", "user", "pass"]),
  },
};

export function workspaceFormProvidersList(): Array<{
  provider: FormProvider;
  displayName: string;
  configured: true;
  kind: "form";
  fields: FormField[];
}> {
  return FORM_PROVIDERS.map((provider) => {
    const def = FORM_PROVIDER_DEFS[provider];
    return {
      provider,
      displayName: def.displayName,
      configured: true as const,
      kind: "form" as const,
      fields: def.fields,
    };
  });
}

/** Trim, apply field defaults, and enforce required fields. Never logged. */
function normalizeValues(def: FormProviderDef, raw: Record<string, string> | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of def.fields) {
    const input = raw?.[field.name];
    const trimmed = typeof input === "string" ? input.trim() : "";
    const value = trimmed || field.defaultValue || "";
    if (field.required && !value) {
      throw new Error(`${field.label} is required.`);
    }
    if (value) {
      values[field.name] = value;
    }
  }
  return values;
}

/** Strip credential values out of an error message before it leaves this module. */
function scrubSecrets(message: string, def: FormProviderDef, values: Record<string, string>): string {
  let scrubbed = message;
  for (const field of def.fields) {
    if (field.type !== "password") {
      continue;
    }
    const secret = values[field.name];
    if (secret) {
      scrubbed = scrubbed.split(secret).join("[redacted]");
    }
  }
  return scrubbed;
}

const CONNECT_VALIDATE_TIMEOUT_MS = 20_000;

/**
 * For s3, listing the remote root is a ListBuckets call, which bucket-scoped
 * credentials (Cloudflare R2's default per-bucket tokens, common AWS IAM user
 * policies) are denied even though they fully work for bucket operations. An
 * AccessDenied reply still proves the request was signed and authenticated --
 * bad keys fail with a different code (InvalidAccessKeyId /
 * SignatureDoesNotMatch, also HTTP 403, so match the code and not the status),
 * so treat that denial as a successful auth check.
 */
function isAuthenticatedS3Denial(provider: FormProvider, reason: string): boolean {
  return provider === "s3" && /\bAccess ?Denied\b/i.test(reason);
}

export async function workspaceRemoteConnectForm(params: {
  provider: FormProvider;
  values: Record<string, string>;
  label?: string;
  jobId?: string;
}): Promise<WorkspaceRemote> {
  if (!isFormProvider(params.provider)) {
    throw new Error(`Unsupported provider: ${String(params.provider)}`);
  }
  const def = FORM_PROVIDER_DEFS[params.provider];
  const values = normalizeValues(def, params.values);

  const remoteName = makeRemoteName(params.provider, params.jobId);
  try {
    await rcloneRc("config/create", {
      name: remoteName,
      type: def.rcloneType,
      parameters: def.buildParams(values),
      // obscure hashes password-typed backend fields (webdav/sftp pass);
      // s3 keys are not password-typed and correctly stay plain.
      opt: { obscure: true, nonInteractive: true },
    });
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : "unknown error";
    throw new Error(`Could not connect: ${scrubSecrets(reason, def, values)}`, { cause: error });
  }

  // Prove the credentials actually work before keeping the remote.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      rcloneRc("operations/list", { fs: `${remoteName}:`, remote: "", opt: { recurse: false } }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${CONNECT_VALIDATE_TIMEOUT_MS / 1000}s`)),
          CONNECT_VALIDATE_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : "unknown error";
    if (!isAuthenticatedS3Denial(params.provider, reason)) {
      try {
        await rcloneRc("config/delete", { name: remoteName });
      } catch {
        // best-effort cleanup; the failed remote may already be gone
      }
      throw new Error(`Could not connect: ${scrubSecrets(reason, def, values)}`, { cause: error });
    }
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  const db = getDb();
  const id = randomUUID();
  const now = new Date().toISOString();
  const label = params.label?.trim() || def.displayName;
  db.prepare(
    `INSERT INTO workspace_remotes (id, jobId, remoteName, provider, label, createdAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, params.jobId ?? null, remoteName, params.provider, label, now);

  return { id, jobId: params.jobId, remoteName, provider: params.provider, label, createdAt: now };
}
