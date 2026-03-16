param(
  [string]$SourceAsar = ".\\dist\\win-unpacked\\resources\\app.asar",
  [string]$OutDir = ".\\dist\\patch",
  [string]$PatchId = "",
  [string]$PatchTitle = "",
  [string[]]$PatchNotes = @(),
  [string[]]$LooseFileMappings = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-Info([string]$msg) {
  Write-Host "[Patch Builder] $msg"
}

function Normalize-RelativeTarget([string]$value) {
  $v = ""
  if (-not [string]::IsNullOrWhiteSpace($value)) {
    $v = $value.Trim()
  }
  if (-not $v) { throw "Patch target path cannot be empty." }
  $v = $v -replace "/", "\"
  while ($v.StartsWith(".\")) { $v = $v.Substring(2) }
  if ($v.Contains("..")) {
    throw "Patch target path cannot contain '..': $value"
  }
  return $v
}

function Parse-LooseFileMapping([string]$raw) {
  $text = ""
  if (-not [string]::IsNullOrWhiteSpace($raw)) {
    $text = $raw.Trim()
  }
  if (-not $text) { throw "Loose file mapping cannot be empty." }
  $parts = $text -split "=", 2
  if ($parts.Count -ne 2) {
    throw "Loose file mapping must be in 'source=relative\\target' format. Got: $raw"
  }
  $source = Resolve-Path -LiteralPath $parts[0].Trim() -ErrorAction Stop
  $target = Normalize-RelativeTarget $parts[1]
  return @{
    Source = $source.Path
    Target = $target
  }
}

$root = Resolve-Path "."
$src = Resolve-Path -LiteralPath $SourceAsar -ErrorAction Stop
$targetRoot = Join-Path $root.Path $OutDir

if (-not (Test-Path $targetRoot)) {
  New-Item -Path $targetRoot -ItemType Directory | Out-Null
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$patchDir = Join-Path $targetRoot "qsys-patch-$stamp"
New-Item -Path $patchDir -ItemType Directory | Out-Null

Write-Info "Patch folder: $patchDir"
Copy-Item -LiteralPath ".\\tools\\patch\\update-qsys-asar.ps1" -Destination (Join-Path $patchDir "update-qsys-asar.ps1") -Force
Copy-Item -LiteralPath ".\\tools\\patch\\Run-QSys-Patch-Update.bat" -Destination (Join-Path $patchDir "Run-QSys-Patch-Update.bat") -Force

$manifestPatchId = if ([string]::IsNullOrWhiteSpace($PatchId)) { "qsys-patch-$stamp" } else { $PatchId.Trim() }
$manifestTitle = if ([string]::IsNullOrWhiteSpace($PatchTitle)) { "QSys Patch $stamp" } else { $PatchTitle.Trim() }
$normalizedNotes = @($PatchNotes | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { $_.Trim() })
$looseFiles = @($LooseFileMappings | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { Parse-LooseFileMapping $_ })

$mode = "full-asar"
$manifestFiles = @()
$summaryLines = New-Object System.Collections.Generic.List[string]

if ($looseFiles.Count -gt 0) {
  $mode = "loose-files"
  $filesRoot = Join-Path $patchDir "files"
  New-Item -Path $filesRoot -ItemType Directory | Out-Null
  foreach ($entry in $looseFiles) {
    $targetFile = Join-Path $filesRoot $entry.Target
    $targetDir = Split-Path -Parent $targetFile
    if ($targetDir -and -not (Test-Path $targetDir)) {
      New-Item -Path $targetDir -ItemType Directory -Force | Out-Null
    }
    Copy-Item -LiteralPath $entry.Source -Destination $targetFile -Force
    $sizeBytes = (Get-Item -LiteralPath $targetFile).Length
    $manifestFiles += [ordered]@{
      source = (Split-Path -Leaf $entry.Source)
      packagePath = ("files\" + $entry.Target).Replace("\\", "/")
      targetPath = $entry.Target.Replace("\\", "/")
      sizeBytes = $sizeBytes
    }
    $summaryLines.Add("Loose file: $($entry.Target)")
  }
} else {
  Copy-Item -LiteralPath $src.Path -Destination (Join-Path $patchDir "app.asar") -Force
  $asarSizeBytes = (Get-Item -LiteralPath (Join-Path $patchDir "app.asar")).Length
  $manifestFiles += [ordered]@{
    source = (Split-Path -Leaf $src.Path)
    packagePath = "app.asar"
    targetPath = "resources/app.asar"
    sizeBytes = $asarSizeBytes
  }
  $summaryLines.Add("Full app.asar replacement")
}

foreach ($line in $normalizedNotes) {
  $summaryLines.Add($line)
}

$manifest = [ordered]@{
  patchId = $manifestPatchId
  title = $manifestTitle
  createdAt = (Get-Date).ToString("s")
  mode = $mode
  summary = @($summaryLines.ToArray())
  files = @($manifestFiles)
}

$manifestPath = Join-Path $patchDir "patch-manifest.json"
$manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

$readmePath = Join-Path $patchDir "PATCH_SUMMARY.txt"
@(
  "Patch ID: $manifestPatchId"
  "Title: $manifestTitle"
  "Created: $($manifest.createdAt)"
  "Mode: $mode"
  ""
  "Included in this patch:"
  @($summaryLines.ToArray() | ForEach-Object { "- $_" })
) | Set-Content -LiteralPath $readmePath -Encoding UTF8

$zipPath = "$patchDir.zip"
if (Test-Path $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
Compress-Archive -Path (Join-Path $patchDir "*") -DestinationPath $zipPath

Write-Info "Done."
Write-Info "Folder: $patchDir"
Write-Info "Zip:    $zipPath"
