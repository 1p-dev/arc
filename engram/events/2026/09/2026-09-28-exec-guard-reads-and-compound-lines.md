> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Exec: the permission-file guard refuses writes only; compound lines ask about their real programs (2026-09-28)

Lane `{approvals}` for `{a80}`, branch `lane/config-guard-reads` from `9d7de486c`. Two live findings on dev-host (v0.3.267) and one operator ruling.

## The permission-file guard lets reads through

- dev-host, 2026-09-28 00:56 local: a read-only `python3 -c 'import json; p="/home/{operator}/.1p/1p.json"; d=json.load(open(p)); ... print(...)'` was refused as "this would change the config". The old `describePermissionFileWrite` allowed a command naming a permission file only when it parsed and every program was one of a short list of viewers, so python, node, `sed -n`, awk, and anything with `2>/dev/null` or `$(...)` counted as a write.
- Now `runtime/src/infra/exec-shell-reading.ts` reads the line as the shell would (words with their opacity and globs, redirects, heredoc bodies, nested `$(...)`, backquotes and process substitutions), and `runtime/src/infra/exec-permission-files.ts` refuses only a write: an output redirect onto one of the files; a program that changes the files it is given (tee, sponge, mv, rm, ln, chmod, truncate, touch, patch, editors); cp/install/rsync onto one (the destination, or a directory plus the source's basename); `sed -i`, `perl -i`, `yq -i`, `dd of=`, `curl -o`, `sort -o`; a script (`python3 -c`, `node -e`, a heredoc, SQL for sqlite3) with a write call, in a command that names one of the files; and the CLI's own writes, which name no file (`easy|openclaw config set|unset`, bare `config`, `approvals set`, `approvals allowlist add`, `gateway call config.patch|config.apply|config.set|exec.approvals.set`). The last closes the gap noted on 2026-09-27 (an agent's shell calling `1p gateway call config.patch`).
- Where a command hides its target (`> "$f"`, `xargs rm`, `find -exec rm {}`, a script file handed the path) it is refused when it names one of the files anywhere. Relative names and globs are resolved from the command's directory; a word's name is matched exactly, so `1p.json.bak` is not the config.
- Tests: `runtime/src/infra/exec-permission-files.test.ts` lists 29 reads that must run and 53 writes that must be refused.

## A compound line asks about its new programs, not `cd`

- dev-host: the card for `cd dir && weasyprint a.html a.pdf 2>&1 | tail -5; pdfinfo a.pdf | grep ...; pdftoppm ... && ls` listed `programs: ["cd"]` with `alwaysAllowPersists: false`. Three causes: `evaluateShellAllowlist` stops at the first unsatisfied chain part (right for a verdict, wrong for naming programs); `cd` is a builtin no rule can name; `2>&1` made the line unreadable, so Always could not persist.
- A second dev-host line, `command -v gws; gws --version; command -v pdfinfo`, gave `programs: ["command"]`. `command -v`/`-V` and `type` are lookups that run nothing (`isLookupBuiltinSegment`), satisfied in every mode like `cd`; `command X` without `-v` still runs X and asks.
- Fix: `cd`, `pushd`, `popd` are satisfied (`isDirectoryBuiltinSegment` in `exec-approvals-analysis.ts`) and a rebuilt line keeps them by name (a `cd` found on PATH would move nothing); after one, a program named by a relative path is judged unknown. Redirections that write no file (`2>&1`, `>&2`, `<&-`, `>/dev/null`, `&>/dev/null`) are lifted into `segment.redirects` and put back by `rebuildShellCommandFromSource`; a redirect into a file still makes the line unreadable. The card names programs from `evaluateCompleteShellAllowlist` (every segment, no early stop). `planAllowAlways` keeps only segments nothing satisfies yet. Under strict gates a heredoc anywhere hides Always.

## Everyday list: documents and system information

- Added (operator, 2026-09-28): pdfinfo, pdftotext, pdftoppm, pdfimages, pdffonts, pdfunite, pdfseparate, pdftocairo, qpdf, mutool, weasyprint, wkhtmltopdf, pandoc, tesseract, exiftool, identify, rsvg-convert, soffice, libreoffice, nproc, lscpu (90 in all). `isEverydayInvocation` in `runtime/src/canon/exec-permission-modes.ts` keeps five off the list in a form that runs code: pandoc with a filter, `--pdf-engine`, `-d` or a Lua reader/writer; exiftool with `-if`, `-config`, `-api`, `-p`, `-userParam`, `-@` or `${...}`; `mutool run`; soffice/libreoffice unless `--headless` and `--convert-to`, never with a macro URL. Ghostscript is left out. The UI copy (`ui/src/lib/permissionModes.ts`) is names only and pinned by the parity test.

## Current retrieval

- an internal note
