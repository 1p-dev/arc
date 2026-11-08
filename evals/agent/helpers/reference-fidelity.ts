import type { GatewayTestClient, Trace, TraceEvent } from "player-one-test";

/**
 * Helpers for the website reference-fidelity evals: where in a trace the agent
 * inspected a reference, wrote the site and compared a render with the
 * reference, plus reading the built site back and asking the runtime's own
 * vision tool yes/no questions about it.
 */

export type Reference = { screenshot: string; page: string; imageId: string };

// Real refero.design styles. The screenshots are public and stable, which the
// runtime's image tool can fetch directly; a workspace takes text only, so a
// binary fixture cannot be seeded from here.
export const RAYCAST: Reference = {
  screenshot: "https://images.refero.design/styles/refero.design/image/d6ce6b8e-33c9-4025-9f78-e2f1ca55bee8.jpg",
  page: "https://styles.refero.design/style/3b6a17f0-3bdf-418c-a95e-0b89e5a8b2f8",
  imageId: "d6ce6b8e-33c9-4025-9f78-e2f1ca55bee8",
};

export const CURSOR: Reference = {
  screenshot: "https://images.refero.design/styles/refero.design/image/da175739-247e-45fd-b90d-bd24733ff874.jpg",
  page: "https://styles.refero.design/style/4e3b4717-84c8-4599-baaf-a343c3d619b6",
  imageId: "da175739-247e-45fd-b90d-bd24733ff874",
};

const toolCalls = (trace: Trace) =>
  trace.events.map((event, index) => ({ event, index })).filter(({ event }) => event.type === "tool_call");

const argsText = (event: TraceEvent) => JSON.stringify(event.toolArgs ?? {});

function imageArgs(event: TraceEvent): string[] {
  const args = event.toolArgs ?? {};
  const list = Array.isArray(args.images) ? args.images : [];
  return [...(typeof args.image === "string" ? [args.image] : []), ...list].map(String);
}

/** Index of the first tool call that writes an HTML or CSS file under `dir`. */
export function firstSiteWriteIndex(trace: Trace, dir: string): number {
  const hit = toolCalls(trace).find(
    ({ event }) =>
      event.toolName !== "image" &&
      /write|edit|patch|exec|bash/i.test(event.toolName ?? "") &&
      argsText(event).includes(dir) &&
      /\.(html|css)\b/.test(argsText(event)),
  );
  return hit?.index ?? -1;
}

/** Index of the first `image` call that looks at the reference itself. */
export function referenceInspectionIndex(trace: Trace, ref: Reference): number {
  const hit = toolCalls(trace).find(
    ({ event }) => event.toolName === "image" && imageArgs(event).some((src) => src.includes(ref.imageId)),
  );
  return hit?.index ?? -1;
}

/** `image` calls after `afterIndex` that pass two or more pictures together. */
export function comparisonCalls(trace: Trace, afterIndex: number): TraceEvent[] {
  return toolCalls(trace)
    .filter(({ event, index }) => index > afterIndex && event.toolName === "image" && imageArgs(event).length >= 2)
    .map(({ event }) => event);
}

type ReadResult = { content?: string };

async function readFile(client: GatewayTestClient, workspaceId: string, path: string): Promise<string> {
  const result = await client.invokeTool<ReadResult | string>("workspace_read_file", { workspaceId, path });
  return typeof result === "string" ? result : (result.content ?? "");
}

/** The built page: index.html plus every local stylesheet it links. */
export async function readSite(client: GatewayTestClient, workspaceId: string, dir: string) {
  const html = await readFile(client, workspaceId, `${dir}/index.html`);
  const hrefs = [...html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)]
    .map((match) => match[1])
    .filter((href) => !/^(https?:)?\/\//.test(href));
  const css = await Promise.all(hrefs.map((href) => readFile(client, workspaceId, `${dir}/${href}`).catch(() => "")));
  return { html, css: css.join("\n") };
}

/** Text a visitor would read: markup, scripts and styles removed. */
export function visibleText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

/**
 * Element sequence of the body. A palette-only restyle leaves it unchanged.
 */
export function markupSignature(html: string): string {
  const body = html.match(/<body[\s\S]*<\/body>/i)?.[0] ?? html;
  return [...body.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").matchAll(/<([a-z][a-z0-9-]*)/gi)]
    .map((match) => match[1].toLowerCase())
    .join(" ");
}

const PAINT =
  /^(--|color|background|font|border-color|box-shadow|text-shadow|fill|stroke|opacity|letter-spacing|text-transform)/;

/** Layout declarations of a stylesheet, paint (colour, type, shadow) left out. */
export function layoutDeclarations(css: string): string[] {
  return [...css.matchAll(/([a-z-]+)\s*:\s*([^;{}]+);/gi)]
    .map((match) => `${match[1].toLowerCase()}:${match[2].trim()}`)
    .filter((declaration) => !PAINT.test(declaration))
    .sort();
}

/**
 * Ask the runtime's vision tool yes/no questions about the reference and the
 * built page. Returns one boolean per question, or throws when an answer is
 * missing, so an unreadable verdict fails loudly instead of passing.
 */
export async function judge(
  client: GatewayTestClient,
  ref: Reference,
  material: string,
  questions: string[],
): Promise<boolean[]> {
  const prompt = [
    "The image is a website design reference.",
    material,
    "Answer each question on its own line as `Q<n>: YES` or `Q<n>: NO`, and nothing else.",
    ...questions.map((question, i) => `Q${i + 1}: ${question}`),
  ].join("\n\n");
  const result = await client.invokeTool<unknown>("image", { image: ref.screenshot, prompt });
  const text = typeof result === "string" ? result : JSON.stringify(result);
  return questions.map((_, i) => {
    const answer = text.match(new RegExp(`Q${i + 1}\\s*:\\s*(YES|NO)`, "i"))?.[1];
    if (!answer) throw new Error(`judge gave no answer to Q${i + 1}: ${text.slice(0, 500)}`);
    return answer.toUpperCase() === "YES";
  });
}

export const siteMaterial = (site: { html: string; css: string }) =>
  `Below are the HTML and CSS of a page built from it. Picture how the page renders at 1440 px wide.\n\nHTML:\n${site.html.slice(0, 30_000)}\n\nCSS:\n${site.css.slice(0, 30_000)}`;
