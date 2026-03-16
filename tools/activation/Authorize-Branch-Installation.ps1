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

$baseUrl = Read-Text "Branch server URL" "http://127.0.0.1:3000"
$token = Read-Text "Paste activation token" "" -required

$activateUrl = $baseUrl.TrimEnd("/") + "/api/provider/activate"
$renewUrl = $baseUrl.TrimEnd("/") + "/api/provider/renew"
$body = @{ token = $token } | ConvertTo-Json -Compress

Write-Host ""
Write-Host "Sending token to activation endpoint..." -ForegroundColor Cyan

try {
  $activateRaw = Invoke-WebRequest -Method Post -Uri $activateUrl -ContentType "application/json" -Body $body -TimeoutSec 20
  $activate = $activateRaw.Content | ConvertFrom-Json
  if ($activate.ok) {
    Write-Host "Activation successful." -ForegroundColor Green
    Write-Host ("Branch: {0} ({1})" -f $activate.branchCode, $activate.branchName)
    Write-Host ("Activated At (epoch ms): {0}" -f $activate.activatedAt)
  } else {
    Write-Host ("Activation failed: {0}" -f ($activate.error || "Unknown error")) -ForegroundColor Red
    exit 1
  }
} catch {
  $statusCode = $null
  $msg = $_.Exception.Message
  $raw = ""
  try {
    $statusCode = [int]$_.Exception.Response.StatusCode
    $stream = $_.Exception.Response.GetResponseStream()
    if ($stream) {
      $reader = New-Object System.IO.StreamReader($stream)
      $raw = $reader.ReadToEnd()
      if ($raw) { $msg = "$msg`n$raw" }
    }
  } catch {}
  if ($statusCode -eq 409) {
    Write-Host "Activation endpoint returned 409. Trying renewal endpoint..." -ForegroundColor Yellow
    try {
      $renewRaw = Invoke-WebRequest -Method Post -Uri $renewUrl -ContentType "application/json" -Body $body -TimeoutSec 20
      $renew = $renewRaw.Content | ConvertFrom-Json
      if ($renew.ok) {
        Write-Host "Renewal successful." -ForegroundColor Green
        Write-Host ("Branch: {0} ({1})" -f $renew.branchCode, $renew.branchName)
        Write-Host ("Renewed At (epoch ms): {0}" -f $renew.renewedAt)
      } else {
        Write-Host ("Renewal failed: {0}" -f ($renew.error || "Unknown error")) -ForegroundColor Red
        exit 1
      }
    } catch {
      Write-Host "Renewal request failed:" -ForegroundColor Red
      Write-Host $_.Exception.Message
      exit 1
    }
  } else {
    Write-Host "Activation request failed:" -ForegroundColor Red
    Write-Host $msg
    exit 1
  }
}

Write-Host ""
Write-Host "You can now open Admin Login."
Write-Host ""
Pause
