@echo off
setlocal

cd /d "%~dp0"

echo [QSys Patch] Running patch updater...
powershell -NoProfile -ExecutionPolicy Bypass -File ".\update-qsys-asar.ps1" -ManifestPath ".\patch-manifest.json" -SourceAsar ".\app.asar"
set EXIT_CODE=%ERRORLEVEL%

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [QSys Patch] Update failed with code %EXIT_CODE%.
  echo [QSys Patch] Right-click this BAT file and choose "Run as administrator", then retry.
  pause
  exit /b %EXIT_CODE%
)

echo.
echo [QSys Patch] Update successful.
timeout /t 2 /nobreak >nul
exit /b 0
