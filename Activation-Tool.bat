@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
if exist "%SCRIPT_DIR%tools\activation\dist\gui_new2\QSysActivationTool.Gui.exe" (
  start "" "%SCRIPT_DIR%tools\activation\dist\gui_new2\QSysActivationTool.Gui.exe"
  exit /b 0
)
if exist "%SCRIPT_DIR%tools\activation\dist\gui_new\QSysActivationTool.Gui.exe" (
  start "" "%SCRIPT_DIR%tools\activation\dist\gui_new\QSysActivationTool.Gui.exe"
  exit /b 0
)
if exist "%SCRIPT_DIR%tools\activation\dist\gui\QSysActivationTool.Gui.exe" (
  start "" "%SCRIPT_DIR%tools\activation\dist\gui\QSysActivationTool.Gui.exe"
  exit /b 0
)
if exist "%SCRIPT_DIR%activation-tools\QSysActivationTool.Gui.exe" (
  start "" "%SCRIPT_DIR%activation-tools\QSysActivationTool.Gui.exe"
  exit /b 0
)
if exist "%SCRIPT_DIR%tools\activation\dist\standalone\QSysActivationTool.exe" (
  start "" "%SCRIPT_DIR%tools\activation\dist\standalone\QSysActivationTool.exe"
  exit /b 0
)
if exist "%SCRIPT_DIR%activation-tools\QSysActivationTool.exe" (
  start "" "%SCRIPT_DIR%activation-tools\QSysActivationTool.exe"
  exit /b 0
)
if exist "%SCRIPT_DIR%tools\activation\QSys-Activation-Tool.bat" (
  call "%SCRIPT_DIR%tools\activation\QSys-Activation-Tool.bat"
  exit /b %errorlevel%
)
if exist "%SCRIPT_DIR%activation-tools\QSys-Activation-Tool.bat" (
  call "%SCRIPT_DIR%activation-tools\QSys-Activation-Tool.bat"
  exit /b %errorlevel%
)
echo Could not find QSys activation scripts.
echo Expected:
echo - %SCRIPT_DIR%tools\activation\QSys-Activation-Tool.bat
echo - %SCRIPT_DIR%activation-tools\QSys-Activation-Tool.bat
pause
exit /b %errorlevel%
