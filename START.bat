@echo off
echo Restoring holidays.js...
node backend/scripts/restore_holidays.js
if errorlevel 1 exit /b 1
echo Starting server...
node backend/server.js
