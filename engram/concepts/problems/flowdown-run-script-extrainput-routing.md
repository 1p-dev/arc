# Flowdown run-script extraInput routing

`flowdown_run_script` must pass caller data to scripts under `.extraInput`, not spread those fields into the root stdin payload. Scripts in Flowdown are written against the documented shape:

```json
{
  "runId": "...",
  "dispatchId": "...",
  "inputs": {},
  "previousResults": {},
  "extraInput": {}
}
```

On 2026-04-26 a production flow exposed contract drift: `extraInput: { thread }` arrived as top-level `.thread`, so scripts reading `.extraInput.thread` failed until callers manually double-wrapped. The fix in `plugin/src/tools/flowdown-run-script.ts` restores `extraInput: params.extraInput ?? {}` and intentionally provides `{}` when omitted.

Regression coverage lives in `tests/unit/flowdown-run-script.test.ts`; it executes a real colocated script, captures stdin, asserts `.extraInput` contains caller fields, and asserts fields do not leak to the top level.
