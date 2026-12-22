# -*- mode: python ; coding: utf-8 -*-
# Build with:  pyinstaller PhotoCull.spec                       (lite edition -> dist/PhotoCull)
#              PHOTOCULL_EDITION=ai pyinstaller PhotoCull.spec  (AI edition   -> dist/PhotoCull-AI)
# The AI edition needs requirements-ai.txt installed in the build environment.
import os
import sys
from PyInstaller.utils.hooks import collect_all

# The launcher windows need tkinter. PyInstaller only warns when it is missing,
# and the resulting executable crashes at startup, so stop the build instead.
try:
    import tkinter  # noqa: F401
except ImportError as exc:
    raise SystemExit(
        f'Cannot build: tkinter is not usable in {sys.executable} ({exc}).\n'
        'On Linux install it first, e.g. "sudo apt install python3-tk" (Debian/Ubuntu) '
        'or "sudo dnf install python3-tkinter" (Fedora).'
    )

ai = os.environ.get('PHOTOCULL_EDITION', 'lite').lower() == 'ai'
app_name = 'PhotoCull-AI' if ai else 'PhotoCull'

datas = [('static', 'static')]
binaries = []
hiddenimports = ['photo_cull_watch', 'watchdog.observers', 'watchdog.events']
excludes = []
if ai:
    hiddenimports += ['photo_cull_ai', 'photo_cull_faces']
    for package in ('onnxruntime', 'tokenizers', 'cv2'):
        d, b, h = collect_all(package)
        datas += d
        binaries += b
        hiddenimports += h
else:
    excludes += ['photo_cull_ai', 'photo_cull_faces', 'onnxruntime', 'tokenizers', 'cv2', 'numpy']

a = Analysis(
    ['photo_cull_portable.py'],
    pathex=[],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=excludes,
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name=app_name,
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=not ai,        # UPX can corrupt the GPU runtime libraries
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

if sys.platform == 'darwin':
    app = BUNDLE(exe, name=app_name + '.app', icon=None, bundle_identifier=None)
