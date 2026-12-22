# Ruling (operator, 2026-09-13): run only the battery lanes that the change touches

The operator's words, when four full release batteries were running on successive 231
candidates: "you have 4 release batteries working, that makes no sense unless they're limited to
lanes", "if you know they pass then you don't need to re-run the entire release battery", "only run
things that have changed since last battery".

The Release battery (`.github/workflows/battery.yml`) already takes a `lanes` input, a
comma-separated lane filter (`gh workflow run battery.yml -f ref=<sha> -f lanes=runtime-gateway,tests-unit`);
empty runs every lane. Coordinator practice from now on:

- One full battery per release candidate line, on the first candidate sha.
- A later candidate that differs only in UI, docs or skill assets needs no runtime lane rerun; a
  UI change reruns the `ui` lane; a runtime change reruns the lanes whose sources it touches (test
  helpers under src/gateway -> runtime-gateway and runtime-gateway-full-boot; a tool or refusal
  table -> runtime-agents; platform-tests snapshots -> tests-unit).
- Never leave a superseded battery running: cancel it when a newer candidate replaces it. The
  concurrency group is keyed on the ref, so two runs on different shas do run side by side and eat
  runners.
- The tag needs green on every lane for the tag sha, assembled from the last full run plus the
  lane reruns, with the diff between the two shas stated in the release record.

Related: [[release-chain]], the lane logs are artifacts `battery-log-<lane>` on the run (readable with
`gh run download <run> -n battery-log-<lane>`) while the run is still in progress; the job log
endpoints answer empty until the run completes.
