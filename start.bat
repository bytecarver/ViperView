@echo off
rem Starts the BMS replay viewer and opens it in your browser.
cd /d "%~dp0"
python serve.py %*
pause
