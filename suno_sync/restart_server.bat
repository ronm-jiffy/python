@echo off
rem Restart the suno-sync web player + admin page on this PC (no Docker).
rem Reads .env again, so use this after changing ADMIN_PASSWORD or other settings.
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo First run: creating the Python environment...
    python -m venv .venv || goto :fail
    ".venv\Scripts\python.exe" -m pip install -q -r requirements.txt || goto :fail
)

set PORT=8080
for /f "tokens=1,* delims==" %%a in ('findstr /b "WEB_PORT=" .env 2^>nul') do if not "%%b"=="" set PORT=%%b

echo Stopping the server on port %PORT% (if running)...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:":%PORT% .*LISTENING"') do taskkill /pid %%p /f >nul 2>&1

echo Starting the server...
start "suno-sync server" /min cmd /c ""%~dp0.venv\Scripts\python.exe" "%~dp0local_run.py" serve >> "%~dp0data\server.log" 2>&1"

timeout /t 4 /nobreak >nul
powershell -NoProfile -Command "try { (Invoke-WebRequest -UseBasicParsing http://localhost:%PORT%/healthz -TimeoutSec 5).StatusCode | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
    echo The server did not answer yet. Check data\server.log
    pause
    exit /b 1
)
echo Server is running:  http://localhost:%PORT%/admin
echo (It runs minimized in a window called "suno-sync server". Close that window to stop it.)
timeout /t 5 >nul
exit /b 0

:fail
echo Setup failed - see the messages above.
pause
exit /b 1
