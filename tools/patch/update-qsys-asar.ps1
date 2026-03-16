param(
  [string]$SourceAsar = ".\\app.asar",
  [string]$ManifestPath = ".\\patch-manifest.json",
  [switch]$AutoConfirm,
  [switch]$SkipRestart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-Info([string]$msg) {
  Write-Host "[QSys Patch] $msg"
}

function Ensure-RelativeTarget([string]$value) {
  $v = ""
  if (-not [string]::IsNullOrWhiteSpace($value)) {
    $v = $value.Trim()
  }
  if (-not $v) { throw "Target path cannot be empty." }
  $v = $v -replace "/", "\"
  while ($v.StartsWith(".\")) { $v = $v.Substring(2) }
  if ($v.Contains("..")) {
    throw "Target path cannot contain '..': $value"
  }
  return $v
}

function Load-PatchManifest([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) {
    return $null
  }
  $resolved = Resolve-Path -LiteralPath $path -ErrorAction Stop
  $raw = Get-Content -LiteralPath $resolved.Path -Raw -Encoding UTF8
  if ([string]::IsNullOrWhiteSpace($raw)) {
    throw "Patch manifest is empty."
  }
  return ($raw | ConvertFrom-Json)
}

function Show-PatchSummary($manifest) {
  if (-not $manifest) {
    Write-Info "Patch summary unavailable (legacy package)."
    return
  }
  Write-Host ""
  Write-Host "=== QSys Patch Summary ===" -ForegroundColor Cyan
  if ($manifest.title) { Write-Host "Title: $($manifest.title)" }
  if ($manifest.patchId) { Write-Host "Patch ID: $($manifest.patchId)" }
  if ($manifest.mode) { Write-Host "Mode: $($manifest.mode)" }
  Write-Host "Included in this patch:"
  $summary = @($manifest.summary)
  if ($summary.Count -eq 0) {
    Write-Host "- No summary lines provided."
  } else {
    foreach ($line in $summary) {
      Write-Host "- $line"
    }
  }
  Write-Host ""
}

function Confirm-PatchInstall($manifest, [switch]$SkipPrompt) {
  Show-PatchSummary $manifest
  if ($SkipPrompt) { return }
  $answer = Read-Host "Proceed with this patch? (Y/N)"
  if ([string]::IsNullOrWhiteSpace($answer) -or $answer.Trim().ToUpperInvariant() -notin @("Y", "YES")) {
    throw "Patch cancelled by user."
  }
}

function Resolve-InstallRoot {
  $candidates = @()

  if ($env:LOCALAPPDATA) {
    $candidates += (Join-Path $env:LOCALAPPDATA "Programs\\QSys Local")
  }
  $candidates += "C:\\Program Files\\QSys Local"
  $candidates += "C:\\Program Files (x86)\\QSys Local"

  foreach ($root in $candidates) {
    if (-not (Test-Path $root)) { continue }
    $resources = Join-Path $root "resources"
    $asarPath = Join-Path $resources "app.asar"
    if (Test-Path $asarPath) {
      return @{
        Root = $root
        Resources = $resources
        AsarPath = $asarPath
      }
    }
  }

  throw "Could not find QSys Local installation folder."
}

function Stop-QsysProcess {
  $procs = Get-Process -Name "QSys Local" -ErrorAction SilentlyContinue
  if (-not $procs) {
    Write-Info "QSys Local is not running."
    return
  }

  Write-Info "Stopping QSys Local process..."
  foreach ($p in $procs) {
    try {
      Stop-Process -Id $p.Id -Force -ErrorAction Stop
    } catch {
      throw "Unable to stop QSys Local (PID $($p.Id)). Close it manually and retry."
    }
  }
  Start-Sleep -Milliseconds 500
}

function Ensure-SourceAsar([string]$path) {
  $resolved = Resolve-Path -LiteralPath $path -ErrorAction Stop
  $full = $resolved.Path
  if (-not $full.ToLowerInvariant().EndsWith("app.asar")) {
    throw "Source file must be app.asar. Got: $full"
  }
  return $full
}

function Copy-WithBackup([string]$src, [string]$dst) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $backup = "$dst.bak-$stamp"

  Write-Info "Creating backup: $backup"
  Copy-Item -LiteralPath $dst -Destination $backup -Force

  Write-Info "Copying patch app.asar..."
  Copy-Item -LiteralPath $src -Destination $dst -Force
}

function Copy-FilePatchWithBackup([string]$src, [string]$dst) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $parent = Split-Path -Parent $dst
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -Path $parent -ItemType Directory -Force | Out-Null
  }

  if (Test-Path -LiteralPath $dst) {
    $backup = "$dst.bak-$stamp"
    Write-Info "Creating backup: $backup"
    Copy-Item -LiteralPath $dst -Destination $backup -Force
  } else {
    Write-Info "Target file does not exist yet; creating new file."
  }

  Write-Info "Copying file patch: $dst"
  Copy-Item -LiteralPath $src -Destination $dst -Force
}

function Apply-LooseFilePatch($manifest, $install) {
  $manifestFiles = @($manifest.files)
  if ($manifestFiles.Count -eq 0) {
    throw "Loose-file patch manifest does not contain any files."
  }

  foreach ($entry in $manifestFiles) {
    $packagePath = [string]($entry.packagePath)
    $targetPath = Ensure-RelativeTarget ([string]($entry.targetPath))
    $source = Join-Path $PSScriptRoot $packagePath
    if (-not (Test-Path -LiteralPath $source)) {
      throw "Patch file is missing from package: $packagePath"
    }
    $target = Join-Path $install.Root $targetPath
    Copy-FilePatchWithBackup -src $source -dst $target
  }
}

try {
  Write-Info "Starting patch update..."
  $manifest = Load-PatchManifest $ManifestPath
  Confirm-PatchInstall -manifest $manifest -SkipPrompt:$AutoConfirm

  $install = Resolve-InstallRoot
  Write-Info "Install root: $($install.Root)"

  Stop-QsysProcess

  if ($manifest -and [string]$manifest.mode -eq "loose-files") {
    Write-Info "Applying loose-file patch..."
    Apply-LooseFilePatch -manifest $manifest -install $install
  } else {
    $source = Ensure-SourceAsar $SourceAsar
    Write-Info "Patch source: $source"
    Write-Info "Target asar: $($install.AsarPath)"
    Copy-WithBackup -src $source -dst $install.AsarPath
  }

  if (-not $SkipRestart) {
    $exe = Join-Path $install.Root "QSys Local.exe"
    if (Test-Path $exe) {
      Write-Info "Starting QSys Local..."
      Start-Process -FilePath $exe | Out-Null
    } else {
      Write-Info "QSys Local.exe not found for auto-restart."
    }
  }

  Write-Info "Patch update completed successfully."
  exit 0
} catch {
  Write-Host ""
  Write-Host "[QSys Patch] ERROR: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "[QSys Patch] If install is under Program Files, run this script as Administrator." -ForegroundColor Yellow
  exit 1
}
