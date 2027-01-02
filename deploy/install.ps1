# Self-hosted Arc launcher for Windows with Docker Desktop.
# Runs the existing deploy scripts inside a digest-pinned ephemeral helper container.
[CmdletBinding(PositionalBinding = $false)]
param(
  [ValidateSet('install', 'upgrade', 'restore', 'smoke-check')]
  [string]$ArcAction = 'install',
  [string]$ArcDir = '',
  [string]$ArcHelperImage = '',
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$PassArgs = @()
)

function Invoke-ArcWindows([ref]$ExitCode) {
  Set-StrictMode -Version Latest
  $ErrorActionPreference = 'Stop'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  function Run-Tool([string]$Exe, [string[]]$ToolArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $text = (& $Exe @ToolArgs 2>&1 | Out-String).Trim()
      return @{ Code = $LASTEXITCODE; Text = $text }
    } finally {
      $ErrorActionPreference = $prev
    }
  }

  # Set to the published ghcr.io/1p-dev/arc/installer@sha256:<digest> once built.
  $defaultHelperImage = ''
  $helperImage = if ($ArcHelperImage) { $ArcHelperImage } else { $defaultHelperImage }
  if ($helperImage -notmatch '^ghcr\.io/1p-dev/arc/installer@sha256:[0-9a-f]{64}$') {
    throw "Refusing helper image '$helperImage': expected a digest-pinned ghcr.io/1p-dev/arc/installer@sha256:... image."
  }
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw 'Docker Desktop is not installed. Install it from https://docs.docker.com/desktop/setup/install/windows-install/, accept its licence, start it, and run this again.'
  }
  $endpoint = if ($env:DOCKER_HOST) { $env:DOCKER_HOST.Trim() } else { (Run-Tool 'docker' @('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')).Text }
  if ($endpoint -notmatch '(?i)^npipe://') {
    throw 'Refusing non-local Docker endpoint. Switch to local Docker Desktop and unset DOCKER_HOST.'
  }
  $osRes = Run-Tool 'docker' @('info', '--format', '{{.OSType}}')
  if ($osRes.Code -ne 0) {
    throw 'Docker Desktop is not running. Start Docker Desktop, wait until it is ready, and try again.'
  }
  if ($osRes.Text -ne 'linux') {
    throw "Docker Desktop is in Windows containers mode ($($osRes.Text)). Switch to Linux containers in Docker Desktop's taskbar menu and try again."
  }
  if ((Run-Tool 'docker' @('compose', 'version')).Code -ne 0) {
    throw 'Docker Compose v2 is missing. Update Docker Desktop and try again.'
  }

  $cleanArgs = @($PassArgs)
  $isNonInteractive = ($cleanArgs -contains '--non-interactive') -or ($cleanArgs -contains '-y')
  $isDryOrHelp = ($cleanArgs -contains '--dry-run') -or ($cleanArgs -contains '-h') -or ($cleanArgs -contains '--help')
  $skipSmoke = $isDryOrHelp -or ($cleanArgs -contains '--skip-smoke')

  $dir = $ArcDir
  if ($dir -eq '' -and $ArcAction -eq 'install') {
    $defaultDir = Join-Path $env:USERPROFILE 'arc'
    if (-not $isNonInteractive -and -not $isDryOrHelp -and -not [Console]::IsInputRedirected) {
      $entered = Read-Host "Install directory [$defaultDir]"
      $dir = if ($entered -and $entered.Trim() -ne '') { $entered.Trim() } else { $defaultDir }
    } else {
      $dir = $defaultDir
    }
  } elseif ($dir -eq '') {
    $dir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
  }

  $needsAclLock = $false
  if ($ArcAction -eq 'install') {
    if (-not (Test-Path -LiteralPath $dir)) {
      New-Item -ItemType Directory -Force -Path $dir | Out-Null
      $needsAclLock = $true
    } elseif (-not (Test-Path -LiteralPath $dir -PathType Container)) {
      throw "Path '$dir' is not a folder. Choose an empty folder."
    } elseif (@(Get-ChildItem -LiteralPath $dir -Force).Count -eq 0) {
      $needsAclLock = $true
    } else {
      $versionsFile = Join-Path $dir 'versions.env'
      if (-not (Test-Path -LiteralPath $versionsFile -PathType Leaf) -or ([string](Get-Content -LiteralPath $versionsFile -Raw)) -notmatch '(?m)^ARC_VERSION=') {
        throw "Folder '$dir' is not empty and does not hold an Arc install. Choose an empty folder."
      }
    }
  } elseif (-not (Test-Path -LiteralPath $dir -PathType Container)) {
    throw "Install directory not found: $dir"
  }

  $installDir = (Resolve-Path -LiteralPath $dir).Path.TrimEnd('\')
  $envFile = Join-Path $installDir '.env'
  $existedBefore = Test-Path -LiteralPath $envFile
  if (($ArcAction -eq 'upgrade' -or $ArcAction -eq 'restore') -and -not $existedBefore) {
    throw "Cannot find $envFile. Run the installer first."
  }
  if ($needsAclLock -and -not $isDryOrHelp) {
    $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $aclRes = Run-Tool 'icacls.exe' @($installDir, '/inheritance:r', '/grant:r', "*${userSid}:(OI)(CI)F", '*S-1-5-18:(OI)(CI)F')
    if ($aclRes.Code -ne 0) {
      throw "Could not restrict Windows permissions on '$installDir'. Stopping before writing secrets."
    }
  }

  $targetScript = @{ install = '/opt/arc/install.sh'; upgrade = '/arc/upgrade.sh'; restore = '/arc/restore.sh'; 'smoke-check' = '/arc/smoke-check.sh' }[$ArcAction]
  $containerArgs = if ($ArcAction -eq 'smoke-check') { @() } else { @('--dir', '/arc') }
  $nextIsPath = $false
  $mappedRestore = $false
  foreach ($arg in $cleanArgs) {
    if ($arg -eq '--dir' -or $arg -like '--dir=*') {
      throw 'Pass -ArcDir instead of --dir on Windows.'
    }
    if ($arg -eq '--backup-dir' -or $arg -like '--backup-dir=*') {
      throw '--backup-dir is not supported on Windows; backups stay inside the install folder.'
    }
    if ($arg -eq '--allow-remote-docker') {
      throw 'Remote Docker endpoints are not supported on Windows.'
    }
    if ($ArcAction -eq 'upgrade' -and $arg -eq '--restore') {
      $containerArgs += $arg
      $nextIsPath = $true
    } elseif ($nextIsPath -or ($ArcAction -eq 'restore' -and -not $mappedRestore -and -not $arg.StartsWith('-'))) {
      if ($arg -match '^([A-Za-z]:|[/\\])|(^|[/\\])\.\.($|[/\\])') {
        throw "Use a relative path inside '$installDir', such as backups\<folder>."
      }
      $containerArgs += ($arg -replace '\\', '/')
      $nextIsPath = $false
      $mappedRestore = $true
    } else {
      $containerArgs += $arg
    }
  }

  $ttyFlag = if ($isNonInteractive -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { '-i' } else { '-it' }
  $dockerArgs = @(
    'run', '--rm', $ttyFlag, '-w', '/arc',
    '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', "${installDir}:/arc",
    '-e', 'ARC_IN_CONTAINER=1', '-e', "ARC_HOST_DIR=$installDir",
    $helperImage, 'bash', $targetScript
  ) + $containerArgs

  & docker @dockerArgs
  $ExitCode.Value = $LASTEXITCODE
  if ($ExitCode.Value -ne 0) {
    return
  }

  if (-not $skipSmoke -and (Test-Path -LiteralPath $envFile) -and -not ($ArcAction -eq 'install' -and $existedBefore)) {
    $port = '8080'
    foreach ($line in Get-Content -LiteralPath $envFile) {
      if ($line -match '^\s*(?:export\s+)?HTTP_PORT\s*=\s*["'']?(\d+)["'']?(?:\s+#.*)?\s*$') {
        $port = $Matches[1]
      }
    }
    try {
      $resp = Invoke-WebRequest -UseBasicParsing -Uri "http://localhost:${port}/health" -TimeoutSec 10
    } catch {
      throw "Arc did not answer on http://localhost:${port}/health from Windows: $($_.Exception.Message)"
    }
    if ($resp.StatusCode -ne 200) {
      throw "Arc did not answer on http://localhost:${port}/health (HTTP $($resp.StatusCode))."
    }
  }
}

$arcExit = 0
try {
  Invoke-ArcWindows ([ref]$arcExit)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  $arcExit = 1
}
if ($PSCommandPath) {
  exit $arcExit
}
