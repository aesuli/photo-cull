#!/usr/bin/env bash
# Build single-file Linux executable for Photo Cull.
#   ./build_linux.sh        lite edition -> dist/PhotoCull
#   ./build_linux.sh ai     AI edition   -> dist/PhotoCull-AI
# Entry point: photo_cull_portable.py

set -e

if ! command -v python3 &> /dev/null; then
  echo "python3 was not found on PATH."
  exit 1
fi

# Many distributions ship tkinter separately; without it the executable cannot start.
if ! python3 -c "import tkinter" &> /dev/null; then
  echo "tkinter is not available in $(command -v python3). Install it and run this script again:"
  echo "  Debian/Ubuntu:  sudo apt install python3-tk"
  echo "  Fedora:         sudo dnf install python3-tkinter"
  echo "  Arch:           sudo pacman -S tk"
  echo "  pyenv:          install the Tk development files (e.g. tk-dev), then reinstall this Python"
  exit 1
fi

if [ "$1" = "ai" ]; then
  export PHOTOCULL_EDITION=ai
  REQS="requirements-ai.txt"
  OUT="dist/PhotoCull-AI"
else
  export PHOTOCULL_EDITION=lite
  REQS="requirements.txt"
  OUT="dist/PhotoCull"
fi

python3 -m pip install --upgrade pip
python3 -m pip install pyinstaller -r "$REQS"

python3 -m PyInstaller --noconfirm --clean PhotoCull.spec

echo ""
echo "Build complete: $OUT"
echo "Run the executable with no arguments to open the folder picker launcher."
