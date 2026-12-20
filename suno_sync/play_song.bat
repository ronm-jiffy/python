@echo off
rem Play songs from your Suno library (stream only - nothing is saved). Needs VLC.
rem   play_song.bat [words from the title] [--random ^| --all] [--list]
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
    echo First run: creating the Python environment...
    python -m venv .venv || goto :eof
    ".venv\Scripts\python.exe" -m pip install -q -r requirements.txt || goto :eof
)
".venv\Scripts\python.exe" local_run.py play %*
