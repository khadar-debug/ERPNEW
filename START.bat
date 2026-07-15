@echo off
echo Restoring holidays.js...
node restore_holidays.js
if errorlevel 1 exit /b 1
echo Starting server...
node server.js
