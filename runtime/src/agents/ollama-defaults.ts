export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434";

/**
 * Whether a local Ollama passes this model on to Ollama Cloud, which bills for it: its tag is `cloud`, or a size with
 * `-cloud` behind it (`<id>:cloud`, `<id>:120b-cloud`).
 */
export function runsOnOllamaCloud(modelId: string | undefined): boolean {
  return /:(?:[^:/]+-)?cloud$/iu.test(modelId?.trim() ?? "");
}
