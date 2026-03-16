$ErrorActionPreference = "Stop"

function Read-Text([string]$prompt, [string]$defaultValue = "") {
  $suffix = ""
  if ($defaultValue) { $suffix = " [$defaultValue]" }
  $v = Read-Host "$prompt$suffix"
  if ([string]::IsNullOrWhiteSpace($v)) { return $defaultValue }
  return $v.Trim()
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
  Write-Host "Install Node.js on this provider machine, then run again."
  exit 1
}

$defaultOutDir = Join-Path $scriptDir "..\..\activation-keys"
$outDir = Read-Text "Output folder for keypair" $defaultOutDir

Write-Host ""
Write-Host "Generating activation keypair..." -ForegroundColor Cyan
node $issuerPath gen-keypair --out-dir $outDir
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host ""
Write-Host "Done." -ForegroundColor Green
Write-Host "Keep private_key.pem secret."
Write-Host "Copy public_key.pem to branch PC: C:\ProgramData\QSysLocal\activation\public_key.pem"
Write-Host ""
Pause
