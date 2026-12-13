@echo off
rem Rebuild the private "My songs" page from the synced songs and publish it to GitHub Pages.
rem Needs: git with push access to this repository (SSH key), and PHONE_PAGE_PASSWORD or ADMIN_PASSWORD in .env.
rem "update_phone_page.bat nopause" skips the final pause (used by sync_songs.bat).
setlocal
set NOPAUSE=%~1
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo First run: creating the Python environment...
    python -m venv .venv || goto :fail
    ".venv\Scripts\python.exe" -m pip install -q -r requirements.txt || goto :fail
)

echo Building the page...
".venv\Scripts\python.exe" local_run.py phone-page || goto :fail

git diff --quiet -- web/songs.html
if not errorlevel 1 (
    git ls-files --error-unmatch web/songs.html >nul 2>&1 && (
        echo No changes - the page is already up to date.
        goto :done
    )
)

echo Publishing to GitHub...
git add -- web/songs.html || goto :fail
git commit -q -m "suno_sync: update My songs page" -- web/songs.html || goto :fail
git push -q || goto :fail
echo Done. GitHub updates the page in about a minute:
echo   https://ronm-jiffy.github.io/python/songs.html

:done
if /i not "%NOPAUSE%"=="nopause" pause
exit /b 0

:fail
echo Something failed - see the messages above.
if /i not "%NOPAUSE%"=="nopause" pause
exit /b 1
