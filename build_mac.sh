#!/usr/bin/env bash
# Build single-file Mac executable for Photo Cull.
#   ./build_mac.sh        lite edition -> dist/PhotoCull.app
#   ./build_mac.sh ai     AI edition   -> dist/PhotoCull-AI.app
# Entry point: photo_cull_portable.py

set -e

if ! command -v python3 &> /dev/null; then
  echo "python3 was not found on PATH."
  exit 1
fi

if [ "$1" = "ai" ]; then
  export PHOTOCULL_EDITION=ai
  REQS="requirements-ai.txt"
  OUT="dist/PhotoCull-AI.app"
else
  export PHOTOCULL_EDITION=lite
  REQS="requirements.txt"
  OUT="dist/PhotoCull.app"
fi

python3 -m pip install --upgrade pip
python3 -m pip install pyinstaller -r "$REQS"

python3 -m PyInstaller --noconfirm --clean PhotoCull.spec

echo ""
echo "Build complete: $OUT"
echo "Run the executable with no arguments to open the folder picker launcher."
