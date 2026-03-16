Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

& ".\tools\patch\build-asar-patch.ps1" `
  -SourceAsar ".\dist\patch\app-fixed-20260314-staffperms.asar" `
  -PatchTitle "QSys Combined Fix Patch" `
  -PatchNotes @(
    "Seeds super admin rbz1988 / 053787",
    "Enables mobile live updates on LAN",
    "Removes forced display pair code",
    "Expands STAFF queue permissions"
  )
