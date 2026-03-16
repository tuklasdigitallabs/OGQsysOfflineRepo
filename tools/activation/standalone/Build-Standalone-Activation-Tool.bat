@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "PROJECT=%SCRIPT_DIR%ActivationTool.csproj"
set "OUT_DIR=%SCRIPT_DIR%..\dist\standalone"

dotnet publish "%PROJECT%" -c Release -r win-x64 --self-contained true ^
  /p:PublishSingleFile=true ^
  /p:IncludeNativeLibrariesForSelfExtract=true ^
  -o "%OUT_DIR%"

if errorlevel 1 (
  echo Build failed.
  exit /b 1
)

echo.
echo Build successful.
echo EXE: %OUT_DIR%\QSysActivationTool.exe
endlocal
