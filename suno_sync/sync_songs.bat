@echo off
rem One click: fetch newly unlocked Suno songs, tag + upload them to Google Drive,
rem then rebuild and publish the "My songs" phone page.
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo First run: creating the Python environment...
    python -m venv .venv || goto :fail
    ".venv\Scripts\python.exe" -m pip install -q -r requirements.txt || goto :fail
)

echo === 1/2  Syncing new songs from Suno ===
".venv\Scripts\python.exe" local_run.py sync
set SYNC_RESULT=%errorlevel%
if not "%SYNC_RESULT%"=="0" (
    echo.
    echo Some songs failed to sync - see the messages above.
    echo If it says SunoAuthError, paste a fresh Suno cookie into data\suno_cookie.txt.
)

echo.
echo === 2/2  Updating the phone page ===
call "%~dp0update_phone_page.bat" nopause || goto :fail

echo.
if "%SYNC_RESULT%"=="0" (echo All done.) else (echo Done, but some songs failed - see above.)
pause
exit /b %SYNC_RESULT%

:fail
echo Something failed - see the messages above.
pause
exit /b 1
