import type { GatewayClient } from "@/gateway/client";

export type ProjectSkillLibrary = "skills" | "skill-data";
export type ProjectSkillVisibility = "force" | "hint" | "search" | "routed";

export interface ProjectSkillMetadata {
  projectId: string;
  library: ProjectSkillLibrary;
  name: string;
  visibility: ProjectSkillVisibility;
  updatedAt: string;
}

export interface ProjectSkillsPage {
  items: ProjectSkillMetadata[];
  nextCursor: string | null;
}

export async function listProjectSkills(
  gateway: GatewayClient,
  input: {
    projectId: string;
    query?: string;
    cursor?: string;
    limit?: number;
  },
): Promise<ProjectSkillsPage> {
  const response = await gateway.request("project.skills.list", input);
  if (!response.ok || !response.payload) {
    throw new Error(
      response.error?.message ?? "Failed to load project skills.",
    );
  }
  const payload = response.payload as {
    items?: ProjectSkillMetadata[];
    nextCursor?: string | null;
  };
  return {
    items: payload.items ?? [],
    nextCursor: payload.nextCursor ?? null,
  };
}

async function projectSkillMutation(
  gateway: GatewayClient,
  method: string,
  input: Record<string, unknown>,
): Promise<void> {
  const response = await gateway.request(method, input);
  if (!response.ok) {
    throw new Error(response.error?.message ?? `${method} failed`);
  }
}

export async function setProjectSkillVisibility(
  gateway: GatewayClient,
  input: {
    projectId: string;
    name: string;
    visibility: Exclude<ProjectSkillVisibility, "routed">;
  },
): Promise<void> {
  await projectSkillMutation(gateway, "project.skills.visibility", input);
}

export async function trashProjectSkill(
  gateway: GatewayClient,
  input: {
    projectId: string;
    name: string;
    library: ProjectSkillLibrary;
  },
): Promise<void> {
  await projectSkillMutation(gateway, "project.skills.trash", input);
}
