@echo off
title Rooman ERP - Restart
cd /d "%~dp0"

echo.
echo  ==========================================
echo    Rooman ERP - Stopping old server...
echo  ==========================================
echo.

:: Kill any node process running on port 3000
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":3000 "') do (
  echo Killing process %%a on port 3000...
  taskkill /f /pid %%a >nul 2>&1
)

:: Also kill any stray node processes from this folder
taskkill /f /im node.exe >nul 2>&1

timeout /t 2 /nobreak >nul

echo  Old server stopped.
echo.
echo  ==========================================
echo    Setting up database...
echo  ==========================================
echo.

node --no-warnings backend/scripts/seed.js

echo.
echo  ==========================================
echo    Open your browser: http://localhost:3000
echo    Then press Ctrl+Shift+R (hard refresh)
echo  ==========================================
echo.
echo  Login:  admin@rooman.net / Admin@123
echo  Ctrl+C to stop.
echo.

node --no-warnings backend/server.js
pause
