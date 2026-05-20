export interface ModelConfig {
  primary?: string;
  fallbacks?: string[];
}

export function toModelList(cfg: ModelConfig): string[] {
  const list: string[] = [];
  if (cfg.primary) list.push(cfg.primary);
  for (const fb of cfg.fallbacks ?? []) {
    if (!list.includes(fb)) list.push(fb);
  }
  return list;
}

export function fromModelList(list: string[]): ModelConfig {
  if (list.length === 0) return {};
  return {
    primary: list[0],
    fallbacks: list.length > 1 ? list.slice(1) : undefined,
  };
}

export function parseModelConfig(value: string | ModelConfig | undefined): ModelConfig {
  if (!value) return {};
  if (typeof value === "string") return { primary: value };
  return { primary: value.primary, fallbacks: value.fallbacks };
}

export function modelListsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}
