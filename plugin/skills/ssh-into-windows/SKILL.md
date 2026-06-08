---
name: ssh-into-windows
description: "Connect Easy to a Windows machine using OpenSSH, then run PowerShell / CIM / WMI diagnostics over SSH. Use when the operator wants Easy to reach a Windows PC, install or test Windows OpenSSH Server, add Easy's public key, fix authorized_keys permissions, run Windows APIs remotely, or diagnose OBS / camera / USB / device issues on Windows. Prefer OpenSSH; mention WinRM / PowerShell Remoting and RDP only as alternatives."
metadata:
  {"openclaw": {"emoji": "🪟"}}
---

# SSH into Windows

Use this skill when the operator wants Easy to connect to a Windows machine and work through Windows APIs. The preferred route is **Windows OpenSSH Server + PowerShell over SSH**: it is simple from a Linux host, works on LAN / VPN / Tailscale, uses SSH keys, and avoids most WinRM authentication friction.

## Core position

Prefer this stack:

1. Windows OpenSSH Server on the Windows machine.
2. Easy host public key in the Windows account's allowed-key file.
3. `ssh <user>@<host> "powershell -NoProfile -Command ..."` from Easy.
4. Run PowerShell, CIM, WMI, Windows CLI tools, and application APIs from there.

Mention alternatives briefly only when relevant:

- **WinRM / PowerShell Remoting**: native Windows admin API, but auth and HTTPS / trusted-host setup are fussier outside a domain.
- **WMI / CIM remote**: powerful, usually rides over WinRM for remote use.
- **RDP / GUI automation**: useful for visual control, but not the first choice for scripted diagnostics.
- **Easy / OpenClaw node pairing**: useful when a node host is already installed, but if the operator asks for raw Windows APIs, SSH + PowerShell is usually faster.

## Security rules

- Never ask for or store the Windows account password in chat.
- Never ask for or store private SSH keys.
- It is safe to share the Easy host's **public** key with the operator.
- Use key auth, and stay on LAN / VPN / Tailscale. Do **not** recommend opening SSH or WinRM directly to the public internet.
- If a credential is required, collect it via `user_prompt` as a secret with durable persistence, not chat.

## Easy host public key

Find the Easy host's public key on the Easy machine:

```bash
for f in ~/.ssh/id_ed25519.pub ~/.ssh/id_rsa.pub; do
  [ -f "$f" ] && { cat "$f"; break; }
done
```

If neither file exists, generate one:

```bash
ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub
```

The single line that begins with `ssh-ed25519 AAAA...` (or `ssh-rsa AAAA...`) is what you give the operator. Treat that line as one unbroken string -- it must be pasted as a single line on Windows.

## Talking the operator through the Windows side

Assume the operator is **non-technical** and has never opened PowerShell. Walk them through each step. Do not paste a wall of commands and expect them to figure it out.

### Step 1 -- Find out what they have

Ask:

1. "What is the Windows PC's name or local IP address?" (e.g. `mypc` or `192.168.1.42`)
2. "What is the Windows username you log in with?" (the name shown on the Windows lock screen / Start menu)
3. "Is that account an Administrator?" (Settings → Accounts → Your info shows "Administrator" under the name if yes)
4. "Are the Easy machine and the Windows PC on the same local network, or connected via VPN / Tailscale?"

The administrator answer matters: Windows treats admin accounts differently for SSH key auth (see Step 4).

### Step 2 -- Open PowerShell as Administrator

Walk them through this exactly:

1. Click the **Start** button (Windows logo, bottom-left).
2. Type **PowerShell**.
3. In the search results, you'll see **Windows PowerShell**. **Right-click** it.
4. Choose **Run as administrator**.
5. Windows will ask "Do you want to allow this app to make changes?" -- click **Yes**.
6. A blue (or black) window opens with a prompt ending in `>`. That is PowerShell with admin rights.

If they're nervous: tell them this is the same window IT people use; nothing happens until they press Enter on a command.

### Step 3 -- Install and start OpenSSH Server

Have them paste these four commands into the admin PowerShell window, one at a time, pressing Enter after each:

```powershell
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Start-Service sshd
Set-Service -Name sshd -StartupType Automatic
New-NetFirewallRule -Name sshd -DisplayName "OpenSSH Server" -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22
```

What each does, in plain English:

1. Installs the OpenSSH Server feature (the "service" that listens for SSH connections).
2. Starts that service right now.
3. Tells Windows to start it automatically every boot.
4. Opens TCP port 22 in the Windows Firewall so the Easy machine can reach it.

If the first command says it's already installed, that's fine -- move on.

Then check the identity Windows sees:

```powershell
whoami
```

The output looks like `pc-name\username`. Note both halves -- you'll use the `username` half to SSH in.

### Step 4 -- Add Easy's public key to the right file

This is where Windows trips people up. There are **two possible files**, and using the wrong one is the #1 cause of "Permission denied (publickey)" later.

#### Case A -- Non-administrator account

If the Windows account is a normal (non-admin) user, the key goes in the user's profile:

```text
C:\Users\<username>\.ssh\authorized_keys
```

Walk them through it in the admin PowerShell window. Replace `PASTE_KEY_HERE` with the **single line** public key from Easy:

```powershell
$key = 'PASTE_KEY_HERE'

New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
Add-Content -Path "$env:USERPROFILE\.ssh\authorized_keys" -Value $key -Encoding ascii

icacls "$env:USERPROFILE\.ssh" /inheritance:r
icacls "$env:USERPROFILE\.ssh" /grant "$($env:USERNAME):F"
icacls "$env:USERPROFILE\.ssh\authorized_keys" /inheritance:r
icacls "$env:USERPROFILE\.ssh\authorized_keys" /grant "$($env:USERNAME):F"

Restart-Service sshd
```

Tell them: "Paste the key inside the single quotes on line 1. Do not add line breaks. It should still look like one long line when you press Enter."

#### Case B -- Administrator account (most home PCs)

This is the gotcha. For administrator users, the Windows OpenSSH server **ignores** the user-profile `authorized_keys` and reads from a system file instead:

```text
C:\ProgramData\ssh\administrators_authorized_keys
```

If the operator's account is an Administrator, use this block in the admin PowerShell window. Replace `PASTE_KEY_HERE` with the single-line public key:

```powershell
$key = 'PASTE_KEY_HERE'

New-Item -ItemType Directory -Force C:\ProgramData\ssh | Out-Null
Add-Content -Path C:\ProgramData\ssh\administrators_authorized_keys -Value $key -Encoding ascii

icacls C:\ProgramData\ssh\administrators_authorized_keys /inheritance:r
icacls C:\ProgramData\ssh\administrators_authorized_keys /grant "Administrators:F"
icacls C:\ProgramData\ssh\administrators_authorized_keys /grant "SYSTEM:F"

Restart-Service sshd
```

The `icacls` lines are not decoration -- if the permissions are too loose **or** the wrong owner has access, OpenSSH silently refuses the key. The three permission commands lock it down to exactly what OpenSSH expects.

If you previously tried Case A on an admin account and it didn't work, that's normal. Do Case B as well; you can leave the user-profile file in place.

### Step 5 -- Tell the operator about the first-connect trust prompt

Before you try connecting, warn them:

> "The first time I connect, my SSH client may show a message about an 'unknown host key fingerprint' and ask yes/no whether to trust it. That's normal for any first SSH connection -- it just means I've never talked to this PC before. I'll only accept it if the address matches the PC we just set up."

Then from Easy:

```bash
ssh -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new \
  '<username>@<host-or-ip>' \
  'powershell -NoProfile -Command "$PSVersionTable.PSVersion.ToString(); whoami; hostname"'
```

`BatchMode=yes` ensures SSH never silently waits for a password prompt that Easy can't answer. `accept-new` accepts a first-seen host key automatically (it will still refuse if the key changes later, which is what you want).

If you see the PowerShell version, `whoami`, and hostname come back -- you're in.

## Troubleshooting login failures

If SSH reaches the server but returns:

```text
Permission denied (publickey,password,keyboard-interactive)
```

Network and `sshd` are working. Do **not** keep trying random hostnames. Check, in order:

1. **Is the key in the right file?**
   - Non-admin account: `C:\Users\<username>\.ssh\authorized_keys`
   - Admin account: `C:\ProgramData\ssh\administrators_authorized_keys`
2. **Is the key really one line?** Open the file in Notepad and confirm it's a single line starting `ssh-ed25519 ` or `ssh-rsa ` with no wrapping.
3. **Are the file permissions strict?** Re-run the `icacls` block from Step 4. Inherited permissions from `C:\Users` are a common silent killer.
4. **Did `Restart-Service sshd` run after the edits?** Changes to `authorized_keys` take effect immediately, but if you edited `sshd_config` you must restart the service.
5. **Are you using the right username?** It is the bare account name from `whoami` on Windows (the part after the `\`), not the email used to log into a Microsoft Account.
6. **Does `sshd_config` override `AuthorizedKeysFile`?** Open `C:\ProgramData\ssh\sshd_config` and confirm this block exists and is not commented out:

   ```text
   Match Group administrators
          AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys
   ```

Verbose diagnostic from Easy:

```bash
ssh -vvv -o BatchMode=yes -o ConnectTimeout=8 '<username>@<host-or-ip>' 'whoami'
```

Read the lines after `Authenticating to ...` -- they say exactly which key file is being offered and why the server rejected it.

## Running Windows APIs over SSH

Once connected, run any PowerShell command remotely:

```bash
ssh <username>@<host-or-ip> 'powershell -NoProfile -Command "Get-PnpDevice -Class Camera | Format-List *"'
```

Useful diagnostics:

```powershell
Get-PnpDevice -Class Camera
Get-PnpDevice -Class USB
Get-CimInstance Win32_PnPEntity | Where-Object { $_.Name -match "camera|video|usb" }
Get-Process
Get-Service sshd
Get-EventLog -LogName System -Newest 50
```

For OBS / camera issues, combine this skill with the `obs-studio` skill: use OBS WebSocket to inspect scenes and sources, and Windows SSH to inspect USB / camera driver state and process locks.

## Use encoded PowerShell for anything non-trivial

A command travels through three layers of quoting before it runs: bash on Easy, the SSH transport, then PowerShell on Windows. Each layer can mangle quotes, and the failures are silent -- a `-match 'rustdesk'` quietly loses its quotes, a path with spaces splits into two arguments. This is the root cause of most messy first attempts.

For anything beyond a one-line `Get-*`, build the script as a here-document, base64-encode it as UTF-16LE, and pass it with `-EncodedCommand`. The encoded blob has no quotes, spaces, or newlines for the lower layers to break:

```bash
ENC=$(python3 - <<'PY'
import base64
script = r'''
Get-Process | Where-Object { $_.ProcessName -match 'rustdesk' } |
  Select-Object ProcessName,Id,Path | Format-Table -AutoSize
'''
print(base64.b64encode(script.encode('utf-16le')).decode())
PY
)

ssh -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new \
  '<username>@<host-or-ip>' \
  "powershell -NoProfile -OutputFormat Text -ExecutionPolicy Bypass -EncodedCommand $ENC"
```

`-EncodedCommand` must be passed as an argument, not piped via stdin. Use UTF-16LE encoding -- that is what PowerShell expects; UTF-8 will fail to decode.

## Launching GUI apps in the active Windows session

SSH commands run in non-interactive session 0, with no desktop attached. A GUI app (RustDesk, OBS, a browser) started with `Start-Process` may exit immediately or launch where the logged-in user cannot see it. To put it on the operator's actual screen, hand it to the active console session via a temporary scheduled task whose principal is the interactive user.

Check there is one first: `quser` must show a row in state `Active` on a `console` session, and that row's username is who you launch as. If nobody is logged in at the machine, there is no desktop to launch into -- stop and ask the operator to log in.

Register a one-shot task, run it, then verify. Send this via the encoded transport above:

```powershell
$task = 'EasyStartRustDesk'
$exe  = 'C:\Program Files\RustDesk\RustDesk.exe'

Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
$action    = New-ScheduledTaskAction -Execute $exe -WorkingDirectory (Split-Path $exe)
$trigger   = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5)
$principal = New-ScheduledTaskPrincipal -UserId '<desktopuser>' -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $task

Start-Sleep -Seconds 5
Get-Process | Where-Object { $_.ProcessName -match 'rustdesk' } | Select-Object ProcessName,Id,Path
```

The two non-obvious parts: `-LogonType Interactive` is what lands the app in the visible desktop rather than headless session 0; and the `ScheduledTasks` cmdlets take the executable as a real argument, unlike `schtasks /Create`, whose command-line quoting breaks on paths with spaces such as `C:\Program Files\...`. End on the `Get-Process` check so success is a definite signal, not an assumption.

The executable path and the interactive username are operator-specific -- discover them (the path via a recursive search under `C:\Program Files*` and `%LOCALAPPDATA%` if unknown) and save them to memory rather than hard-coding here.

## What to record after a successful setup

Once a Windows machine is set up and working, save the connection facts (host / IP, username, whether the account is admin, which key file the key landed in) to the operator's memory system so future sessions don't have to redo the discovery. Do **not** save them in this skill file -- those are operator-specific and belong in memory, not in committed skill text.
