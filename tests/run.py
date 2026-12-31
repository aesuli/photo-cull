#!/usr/bin/env python
"""Run the test suites.

    python tests/run.py                 # backend + browser tests on small synthetic folders
    python tests/run.py viewer zoom     # only the named suites
    python tests/run.py --large 20000   # also run the grid suite and a timing report on N images

Needs Python with Pillow and CherryPy (see requirements.txt; add requirements-ai.txt to also exercise the AI edition), Node 22+ (global WebSocket and fetch)
and a Chromium-based browser (Edge or Chrome). Set BROWSER=<path> to choose one.
"""
import argparse
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import fixtures  # noqa: E402

# suite -> (fixture builder, script)
SUITES = {
    "features": ("basic", "features.mjs"),
    "profiles": ("basic", "profiles.mjs"),
    "viewer": ("viewer", "viewer.mjs"),
    "zoom": ("viewer", "zoom.mjs"),
    "mobile": ("viewer", "mobile.mjs"),
    "install": ("basic", "install.mjs"),
    "ai": ("basic", "ai.mjs"),
    "grid": ("grid", "grid.mjs"),
    "perf": ("grid", "perf.mjs"),
}
DEFAULT = ["backend", "features", "profiles", "ai", "viewer", "zoom", "mobile", "install", "grid"]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def find_browser():
    if os.environ.get("BROWSER"):
        return os.environ["BROWSER"]
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    for name in ("microsoft-edge", "google-chrome", "chromium", "chromium-browser", "chrome", "msedge"):
        found = shutil.which(name)
        if found:
            candidates.insert(0, found)
    return next((c for c in candidates if os.path.exists(c)), None)


def run_backend():
    ok = True
    for pattern in ("test_backend.py", "test_profiles.py", "test_ai.py", "test_faces.py"):
        suite = unittest.defaultTestLoader.discover(str(HERE), pattern=pattern)
        ok = unittest.TextTestRunner(verbosity=1).run(suite).wasSuccessful() and ok
    return ok


def run_browser_suite(name, fixture, script, browser, work, large):
    photos = work / f"photos_{name}"
    data = work / f"data_{name}"
    print(f"\n=== {name} ===", flush=True)
    t0 = time.time()
    if fixture == "basic":
        fixtures.make_basic(photos)
    elif fixture == "viewer":
        fixtures.make_viewer(photos)
    else:
        fixtures.make_grid(photos, large or 3000)
    print(f"fixtures ready in {time.time() - t0:.1f}s", flush=True)

    port = free_port()
    log = open(work / f"server_{name}.log", "w")
    server = subprocess.Popen(
        [sys.executable, str(ROOT / "photo_cull.py"), str(photos), "--data-dir", str(data), "--port", str(port)],
        stdout=log, stderr=subprocess.STDOUT, cwd=ROOT,
    )
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=1).read()
                break
            except Exception:
                if server.poll() is not None:
                    print("server failed to start; see", log.name)
                    return False
                time.sleep(0.2)
        env = dict(
            os.environ,
            TEST_BROWSER=browser,
            TEST_URL=f"http://127.0.0.1:{port}/",
            TEST_PROFILE=str(work / f"profile_{name}"),
            TEST_CDP_PORT=str(free_port()),
            TEST_SERVER_PID=str(server.pid),
        )
        try:
            return subprocess.run(["node", str(HERE / script)], env=env, timeout=900).returncode == 0
        except subprocess.TimeoutExpired:
            print("TIMEOUT")
            return False
    finally:
        server.terminate()
        try:
            server.wait(10)
        except subprocess.TimeoutExpired:
            server.kill()
        log.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("suites", nargs="*", help=f"any of: backend, {', '.join(SUITES)} (default: {' '.join(DEFAULT)})")
    parser.add_argument("--large", type=int, metavar="N", help="image count for the grid and perf suites (adds perf to the default run)")
    parser.add_argument("--keep", action="store_true", help="keep the temporary folders")
    args = parser.parse_args()

    names = args.suites or (DEFAULT + (["perf"] if args.large else []))
    unknown = [n for n in names if n != "backend" and n not in SUITES]
    if unknown:
        parser.error("unknown suite(s): " + ", ".join(unknown))

    results = {}
    work = Path(tempfile.mkdtemp(prefix="photo_cull_tests_"))
    try:
        for name in names:
            if name == "backend":
                results[name] = run_backend()
                continue
            browser = find_browser()
            if not browser or not shutil.which("node"):
                print(f"skipping {name}: needs node and a Chromium-based browser (set BROWSER=<path>)")
                results[name] = None
                continue
            fixture, script = SUITES[name]
            results[name] = run_browser_suite(name, fixture, script, browser, work, args.large)
    finally:
        if args.keep:
            print("kept", work)
        else:
            shutil.rmtree(work, ignore_errors=True)

    print("\n--- summary ---")
    for name, ok in results.items():
        print(f"{name:10} {'skipped' if ok is None else 'ok' if ok else 'FAILED'}")
    return 0 if all(ok in (True, None) for ok in results.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
