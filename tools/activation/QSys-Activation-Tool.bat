@echo off
setlocal
set "SCRIPT_DIR=%~dp0"

:menu
cls
echo ============================================
echo            QSys Activation Tool
echo ============================================
echo.
echo 1. Generate Keypair (Provider side)
echo 2. Issue Activation Token (Provider side)
echo 3. Authorize Branch Installation (Branch PC)
echo 4. Exit
echo.
set /p CHOICE=Select option (1-4): 

if "%CHOICE%"=="1" (
  call "%SCRIPT_DIR%Generate-Activation-Keypair.bat"
  goto menu
)
if "%CHOICE%"=="2" (
  call "%SCRIPT_DIR%Issue-Activation-Token.bat"
  goto menu
)
if "%CHOICE%"=="3" (
  call "%SCRIPT_DIR%Authorize-Branch-Installation.bat"
  goto menu
)
if "%CHOICE%"=="4" exit /b 0

echo Invalid choice.
timeout /t 1 >nul
goto menu
