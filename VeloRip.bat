@echo off
title VeloRip
cd /d "%~dp0"
python app.py
if errorlevel 1 (
    echo.
    echo VeloRip exited with an error. Press any key to close...
    pause >nul
)
