QSys Patch-Only Update (No VS Code Needed)

Goal
- Update store PCs without running full installer every time.
- Use either:
  - a full resources\app.asar replacement when required
  - a smaller loose-file patch when files outside app.asar are enough

Files in a patch package
- Run-QSys-Patch-Update.bat
- update-qsys-asar.ps1
- patch-manifest.json
- PATCH_SUMMARY.txt
- app.asar (for full-asar patches only)
- files\... (for loose-file patches only)

Store PC update steps
1. Copy the patch folder to the store PC.
2. Open the folder.
3. Double-click: Run-QSys-Patch-Update.bat
4. Review the patch summary shown in the command window.
5. Press Y to continue.
6. If it fails due to permission, right-click the BAT and Run as administrator.
7. Wait for "Update successful".

What the updater does
- Stops "QSys Local" if running
- Shows what is included in the patch before applying it
- For full-asar patches:
  - Backs up old app.asar as app.asar.bak-YYYYMMDD-HHMMSS
  - Copies new app.asar
- For loose-file patches:
  - Backs up each replaced target file as *.bak-YYYYMMDD-HHMMSS
  - Copies only the listed files
- Restarts QSys Local

Build a patch package on dev machine
1. If a full-asar patch is needed, build app first so dist\win-unpacked\resources\app.asar is updated.
2. Run one of:
   Full-asar patch:
   powershell -ExecutionPolicy Bypass -File .\tools\patch\build-asar-patch.ps1

   Full-asar patch with visible notes:
   powershell -ExecutionPolicy Bypass -File .\tools\patch\build-asar-patch.ps1 -PatchTitle "QSys Queue Fixes" -PatchNotes "Mobile live updates over LAN","Display no longer asks for pair code"

   Smaller loose-file patch:
   powershell -ExecutionPolicy Bypass -File .\tools\patch\build-asar-patch.ps1 -LooseFileMappings ".\server\docs\release-notes-2026-03-14.md=server\docs\release-notes-2026-03-14.md" -PatchTitle "Loose File Patch"
3. Output will be in:
   dist\patch\qsys-patch-YYYYMMDD-HHMMSS\
   dist\patch\qsys-patch-YYYYMMDD-HHMMSS.zip

When full installer is still required
- Electron version/runtime changed
- Native dependency binaries changed
- Installer settings/shortcuts/install location changed
