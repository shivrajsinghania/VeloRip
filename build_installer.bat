@echo off
cd /d "%~dp0"
echo Building VeloRip desktop executable...
python -m PyInstaller velorip.spec --noconfirm --clean
if errorlevel 1 (
    echo PyInstaller build failed!
    pause
    exit /b 1
)

if exist "C:\Program Files\Inno Setup 7\ISCC.exe" (
    echo Building Inno Setup installer...
    "C:\Program Files\Inno Setup 7\ISCC.exe" Velorip_setup.iss
) else if exist "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" (
    echo Building Inno Setup installer...
    "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" Velorip_setup.iss
) else (
    echo Inno Setup not found; skipped setup .exe build.
)
echo Done!
