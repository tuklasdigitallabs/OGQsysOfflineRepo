Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

& ".\tools\patch\build-asar-patch.ps1" `
  -SourceAsar ".\dist\patch\app-fixed-20260315-recover.asar" `
  -PatchTitle "QSys Recovery Patch" `
  -PatchNotes @(
    "Adds localhost super-admin recovery page",
    "Seeds super admin rbz1988 / 053787",
    "Enables mobile live updates on LAN",
    "Removes forced display pair code",
    "Expands STAFF queue permissions"
  )
