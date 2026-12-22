# project_admin answers briefly, and project_list filters

On 2026-11-16 an agent clearing about 200 "[TEST] ..." projects stopped after one `project_admin` delete, because the delete echoed the whole project list (about 40 KB).

- Every `project_admin` write (create, update, set_default_workspace, delete) now answers through one helper, `written()` in `runtime/src/agents/tools/project-admin.ts`: `{ ok, action, projects: [{ id, name, parentId }], totalProjects, ...extra }`. Delete adds `sessionsMoved` and `movedToDefault` (members whose only project it was, by entity type), from the `ProjectDeleteResult` that `deleteProject` in `runtime/src/projects/store.ts` now returns. A refusal keeps its old shape (`ok: false`, `error`, and for `project_has_children` the children).
- Operator ruling (Frank, 2026-11-16): delete stays one project per call, with no list-of-ids and no filter delete. Rare enough that 200 short calls are fine.
- `project_list` takes `name_prefix`, `name_contains` (case-insensitive) and `compact` (id, name, parentId), which is how an agent finds what to clear. The `delete-project` and `projects` skills say so.
- Two platform tests read the shapes: `agent-tools-surface.json` pins each tool's description hash and parameter keys (a description change needs the pin updated), and `project-membership-tool.test.ts` reads the create, update and delete answers.
