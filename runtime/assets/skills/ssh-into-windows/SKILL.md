---
name: ssh-into-windows
description: "Connect Player One to any Windows machine through Windows OpenSSH Server and public-key authentication, then run PowerShell and Windows diagnostics safely: installing or testing sshd, authorized_keys files and their ACLs, verifying a connection, copying and running PowerShell scripts, troubleshooting Windows remotely, and launching an application in the logged-in desktop session."
metadata:
  {"player-one": {"summary": "Connecting Player One to a Windows machine over OpenSSH with public-key authentication and running PowerShell or Windows diagnostics: sshd setup, authorized_keys and ACLs, copying scripts, launching an app in the logged-in session. A computer already paired through Sidekick is `sidekick-router`.", "emoji": "🪟"}}
---

# Remote access to Windows

Use Windows OpenSSH Server over a LAN, VPN or Tailscale connection. Once the target is known, load its machine-specific skill or memory before connecting and keep new machine facts there.

## Security

- Player One must authenticate with a public key. Keep the private key on Player One and install only its public key on Windows.
- Never request a Windows password or private SSH key in chat. Use secret collection only when a secret is unavoidable.
- Keep SSH and WinRM on trusted private networks. Never expose them directly to the public internet.
- Do not weaken firewall rules, key-file permissions or SSH authentication to make a connection work.
- Do not change server-wide password-authentication settings unless the operator explicitly requests it and has a verified recovery route.

## Prepare Windows OpenSSH

In an elevated PowerShell session, ensure OpenSSH Server is installed, `sshd` is running and starts automatically:

```powershell
$capability = Get-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
if ($capability.State -ne 'Installed') {
  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
}
Start-Service sshd
Set-Service -Name sshd -StartupType Automatic
Get-Service sshd
```

Verify that Windows Firewall permits inbound TCP/22. Reuse the installer-created `OpenSSH-Server-In-TCP` rule when present. If a rule must be created, scope it to the intended private profile, subnet or Player One source address where practical. Do not disable the firewall.

## Install the public key

Keep each public key as one unbroken line and avoid adding duplicate entries.

For a normal Windows user, use:

```text
C:\Users\<username>\.ssh\authorized_keys
```

Ensure the user owns the file and inherited permissions do not give unrelated accounts write access.

For an account in the local Administrators group, the default Windows OpenSSH configuration commonly uses:

```text
C:\ProgramData\ssh\administrators_authorized_keys
```

That file should allow only Administrators and SYSTEM. For a newly created file, use the well-known SIDs so the ACL command also works on localised Windows installations:

```powershell
$path = 'C:\ProgramData\ssh\administrators_authorized_keys'
icacls.exe $path /inheritance:r
icacls.exe $path /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F'
icacls.exe $path
```

Inspect an existing file before replacing its ACL. Restart `sshd` after changing `sshd_config`; editing an authorised-key file does not normally require a restart.

## Test the connection

Confirm the target address before first use, then make the first test non-interactive:

```bash
ssh -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new <username>@<host> 'powershell -NoProfile -Command hostname'
```

`BatchMode=yes` prevents password prompts. `accept-new` records a first-seen host key and rejects unexpected changes later. Stop and investigate a changed host key rather than deleting the known-host entry blindly.

Verify identity before real work:

```bash
ssh -o BatchMode=yes -o ConnectTimeout=8 <username>@<host> 'powershell -NoProfile -Command "$PSVersionTable.PSVersion.ToString(); whoami; hostname"'
```

If DNS or an alias fails, use the confirmed LAN, VPN or Tailscale address. Do not retry guessed names or addresses. Record the working address, username, administrator status and authorised-key location in the target machine's skill or operator memory.

## Run PowerShell reliably

Use inline commands only for trivial, quote-safe work. Bash, SSH and PowerShell each interpret quoting, so variables, braces, pipelines, nested quotes and paths with spaces are unreliable in a single command.

For non-trivial work:

1. Write a uniquely named temporary `.ps1` file locally.
2. Make the script emit explicit verification output and fail clearly.
3. Copy it to the Windows user's home directory with `scp`.
4. Run it with `powershell -NoProfile -ExecutionPolicy Bypass -File`.
5. Verify the outcome, then remove the temporary script unless the operator wants it retained.

```bash
scp -o BatchMode=yes -o ConnectTimeout=8 ./<script>.ps1 <username>@<host>:<script>.ps1
ssh -o BatchMode=yes -o ConnectTimeout=8 <username>@<host> 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\<username>\<script>.ps1'
```

Use `-EncodedCommand` only for small, self-contained scripts when copying a file is impractical. Encode the command as UTF-16LE and keep it well below command-line length limits.

## Generic diagnostics

Choose the smallest command that answers the question. Useful starting points include:

```powershell
Get-CimInstance Win32_OperatingSystem
Get-CimInstance Win32_ComputerSystem
Get-NetAdapter
Get-PnpDevice -PresentOnly
Get-Process
Get-Service
Get-WinEvent -LogName System -MaxEvents 50
```

Use installed application tools only after loading the target machine's skill or memory. Keep application names, executable paths, service names, hardware details, incident history and repair procedures out of this shared skill.

## Launch in the visible desktop

SSH runs outside the logged-in desktop session, so `Start-Process` may launch headlessly or end when SSH disconnects.

Before launching a GUI application:

1. Run `quser` and confirm the intended user has an active `console` session.
2. Resolve the application path and user from the target machine's skill or memory.
3. Create a uniquely named temporary Scheduled Task with that user as the principal and `-LogonType Interactive`.
4. Start the task and verify the target process explicitly.
5. Remove only the task created for this operation after verification.

Inspect any same-named task before replacing it. If no console session is active, ask the operator to log in rather than launching the application headlessly.

## Machine-specific context

Store the following in the target machine's skill or operator memory:

- confirmed hostname or private address;
- Windows username and administrator status;
- authorised-key location;
- installed applications and services;
- executable and service paths;
- hardware, incident history and device-specific repair procedures.

Load that context before connecting and update it after a successful setup or a newly confirmed change.
