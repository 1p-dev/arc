/**
 * Which Fold Community project a connect names. A person may type a project's
 * slug, which a project can be renamed out of, but the registry, the Fold
 * source and every "a space is connected once" check key on its durable id. A
 * slug is asked of the account's own server with the account's key, so the
 * id compared is the one the server gives, before anything is checked or
 * written (review, 2026-11-20: a slug missed the operator's own Fold source
 * on the project, which the connect then took over).
 */

import { FoldClient } from "../../knowledge/fold-client.js";
import { FOLD_PROJECT_UUID_RE } from "../../knowledge/fold-sources/types.js";
import type { AccountAccess } from "../types.js";

function same(left: unknown, right: string): boolean {
  return typeof left === "string" && left.trim().toLowerCase() === right.toLowerCase();
}

export async function identifyFoldCommunityProject(account: AccountAccess, ref: string): Promise<string | null> {
  const named = ref.trim();
  if (FOLD_PROJECT_UUID_RE.test(named)) {
    // Fold's ids are lower-case; the connect's own probe proves the project.
    return named.toLowerCase();
  }
  let project: { id?: unknown; slug?: unknown };
  try {
    project = await account.key((credential) => new FoldClient(account.url, credential).getProject(named));
  } catch {
    return null;
  }
  if (typeof project.id !== "string" || !FOLD_PROJECT_UUID_RE.test(project.id)) {
    return null;
  }
  return same(project.slug, named) || same(project.id, named) ? project.id.toLowerCase() : null;
}
