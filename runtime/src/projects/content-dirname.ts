/**
 * The folder under the state dir that holds each project's own content,
 * `projects/<projectId>/`: its skill libraries and its `PROJECT-AGENTS.md`.
 * One name, read by the content-root resolver (`skills-store.ts`) and by the
 * instruction files' locations (`instructions/locations.ts`), which must not
 * import the store.
 */
export const PROJECT_CONTENT_DIRNAME = "projects";
