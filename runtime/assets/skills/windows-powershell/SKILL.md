---
name: windows-powershell
description: "The PowerShell quirks that bite an agent running commands on a Windows computer: through Sidekick's exec on a paired PC, over SSH, or from WSL. Load it before the first command whenever PowerShell is the shell. Covers case-insensitive variable names, no grep or head, an empty pipe after a loop in an if/else, -match being a regex, read-only automatic variables such as $pid, the reserved word clean, string arrays joined with +, known folders, elevation and winget MSI failures, calling PowerShell from WSL, a broken profile, WinRT async, JSON bodies to CLIs, and checking what a script made before relying on it."
tier: deferred
tags: [windows, powershell, pwsh, ps1, exec, sidekick, wsl, script, select-string, winget, msiexec, uac, runas]
metadata:
  {"player-one": {"emoji": "🪟"}}
---

# PowerShell on Windows

PowerShell fails quietly. A script that ran without an error has not necessarily done what you meant, so **check what it made before you rely on it or send it**: read the file back, open the image, render the PDF, list the folder.

## The ones that bite most

1. **It is PowerShell, not bash.** `exec` on a Windows computer runs its own shell, PowerShell, unless you pass another `shell`. There is no `grep` (use `Select-String`) and no `head` (use `Select-Object -First 10`). The computer is not this instance, so a path from this side does not exist there.
2. **Variable names ignore case.** `$w` and `$W` are the same variable, and the second assignment silently overwrites the first. Give every variable a distinct name.
3. **No pipe straight after a loop inside `if`/`else`.** It fails with "An empty pipe element is not allowed". Collect first, `$rows = foreach ($f in $files) { ... }`, then pipe `$rows` after the block.
4. **`-match` is a regex, not a wildcard.** `-match '*.esd'` fails with "Quantifier '*' following nothing". Use `-like '*.esd'`, or `$_.Extension -in @('.esd', '.wim')`.
5. **Some automatic variables are read-only or special:** `$pid`, `$host`, `$input`, `$args`, `$_`, `$error`. Never assign to them.
6. **`clean` is a reserved word** in PowerShell 7.4 and later, like `begin`, `process` and `end`, so a function named `Clean` fails ("Missing statement block after 'clean'"). Use verb-noun names.
7. **Strings joined with `+` inside an array** can collapse into one string: `@($a + '\x', "y")`. Use `Join-Path`, or put each element in parentheses.
8. **Elevation.** The shell is not elevated. `Start-Process <exe> -Verb RunAs -Wait -PassThru` raises a UAC prompt the person must accept, so say so first. A `winget` install for all users can fail with MSI error 1603 or 1925: run the MSI it left under `%TEMP%\WinGet\<id>.<version>\` with `msiexec /i <file> /l*v <log>` through RunAs, and read the log before you call it a success or a failure.
9. **From WSL bash,** call Windows tools by full path (`/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`), from a `/mnt/c` folder. Inline PowerShell inside bash quotes mangles nested quotes: write a `.ps1` to a temporary folder, run it with `-NoProfile -ExecutionPolicy Bypass -File`, then delete it. The same goes for anything non-trivial over SSH (`ssh-into-windows`).

## The rest

- **Known folders move.** Never write `C:\Users\<name>\Desktop`: the Desktop or Documents folder may be redirected to OneDrive or another sync folder. Use `[Environment]::GetFolderPath('Desktop')`.
- **A broken profile** fails every shell start. Use `-NoProfile` for the one call, and do not edit the person's profile without asking them.
- **WinRT async calls** have no `.AsTask()` on hand, and a null result is the symptom. Get `System.WindowsRuntimeSystemExtensions.AsTask` for `IAsyncOperation<T>` by reflection, then `MakeGenericMethod`.
- **JSON bodies for a command-line tool** go in through a pipe (`$json | gh api <route> --input -`), not quoted inline.
