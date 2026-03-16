$ErrorActionPreference = "Stop"

function Read-Text([string]$prompt, [string]$defaultValue = "", [switch]$required) {
  while ($true) {
    $suffix = ""
    if ($defaultValue) { $suffix = " [$defaultValue]" }
    $v = Read-Host "$prompt$suffix"
    if ([string]::IsNullOrWhiteSpace($v)) {
      if ($required -and [string]::IsNullOrWhiteSpace($defaultValue)) {
        Write-Host "This field is required." -ForegroundColor Yellow
        continue
      }
      return $defaultValue
    }
    return $v.Trim()
  }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$issuerPath = Join-Path $scriptDir "issuer.js"

if (-not (Test-Path $issuerPath)) {
  Write-Host "issuer.js not found at: $issuerPath" -ForegroundColor Red
  exit 1
}

try {
  $null = node --version
} catch {
  Write-Host "Node.js is required but not found in PATH." -ForegroundColor Red
  exit 1
}

$defaultPriv = Join-Path $scriptDir "..\..\activation-keys\private_key.pem"
$privateKey = Read-Text "Private key path" $defaultPriv -required
if (-not (Test-Path $privateKey)) {
  Write-Host "Private key file not found: $privateKey" -ForegroundColor Red
  exit 1
}

$installId = Read-Text "Install ID from branch machine (/provider-setup)" "" -required
$branchCode = (Read-Text "Branch code (example: MOA)" "" -required).ToUpperInvariant()
$licenseId = Read-Text "License ID" "" -required
$branchName = Read-Text "Branch name (optional)" ""
$issuer = Read-Text "Issuer name" "provider.ops"
$days = Read-Text "Validity days" "365"

$args = @(
  $issuerPath, "issue",
  "--private-key", $privateKey,
  "--install-id", $installId,
  "--branch-code", $branchCode,
  "--license-id", $licenseId,
  "--days", $days,
  "--issuer", $issuer
)
if (-not [string]::IsNullOrWhiteSpace($branchName)) {
  $args += @("--branch-name", $branchName)
}

Write-Host ""
Write-Host "Issuing activation token..." -ForegroundColor Cyan
$out = & node @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$token = ""
$capture = $false
foreach ($line in $out) {
  if ($capture -and -not [string]::IsNullOrWhiteSpace($line)) {
    $token = $line.Trim()
    break
  }
  if ($line -match '^Activation token:\s*$') { $capture = $true }
}

Write-Host ""
if ($token) {
  Write-Host "Activation token generated." -ForegroundColor Green
  try {
    Set-Clipboard -Value $token
    Write-Host "Token copied to clipboard."
  } catch {
    Write-Host "Clipboard copy failed. Copy manually from below." -ForegroundColor Yellow
  }
  Write-Host ""
  Write-Host "TOKEN START" -ForegroundColor Cyan
  Write-Host $token
  Write-Host "TOKEN END" -ForegroundColor Cyan
} else {
  Write-Host "Could not parse token output. Full output:" -ForegroundColor Yellow
  $out | ForEach-Object { Write-Host $_ }
}

Write-Host ""
Write-Host "Next step: run Authorize-Branch-Installation.bat on the branch machine."
Write-Host ""
Pause
