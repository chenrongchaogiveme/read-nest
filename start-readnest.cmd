@echo off
chcp 65001 >nul
setlocal

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-readnest.ps1"
set "READNEST_EXIT=%ERRORLEVEL%"

if not "%READNEST_EXIT%"=="0" (
    echo.
    echo ReadNest failed to start. Exit code: %READNEST_EXIT%.
    echo Check the error above. This launcher never switches ports.
)

echo.
echo Press any key to close this window...
pause >nul
exit /b %READNEST_EXIT%
