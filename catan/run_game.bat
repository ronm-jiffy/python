@echo off
title Catan & Cities and Knights
set PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install
)
echo Starting Catan & Cities and Knights...
start "" http://localhost:5173
call npm run dev
pause
