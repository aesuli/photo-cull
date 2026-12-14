@echo off
setlocal

REM Build single-file Windows executables for Photo Cull.
REM   build_windows_exe.bat        lite edition -> dist\PhotoCull.exe
REM   build_windows_exe.bat ai     AI edition   -> dist\PhotoCull-AI.exe
REM Entry point: photo_cull_portable.py

where py >nul 2>nul
if errorlevel 1 (
  echo Python launcher ^(py^) was not found on PATH.
  exit /b 1
)

py -m pip install --upgrade pip >nul
if errorlevel 1 (
  echo Failed to upgrade pip.
  exit /b 1
)

if /i "%~1"=="ai" (
  set "EDITION=ai"
  set "REQS=-r requirements-ai.txt"
  set "NAME=PhotoCull-AI"
) else (
  set "EDITION=lite"
  set "REQS=-r requirements.txt"
  set "NAME=PhotoCull"
)

py -m pip install pyinstaller %REQS%
if errorlevel 1 (
  echo Failed to install build/runtime dependencies.
  exit /b 1
)

set "PHOTOCULL_EDITION=%EDITION%"
py -m PyInstaller --noconfirm --clean PhotoCull.spec

if errorlevel 1 (
  echo Build failed.
  exit /b 1
)

echo.
echo Build complete: dist\%NAME%.exe
echo Run the EXE with no arguments to open the folder picker launcher.
