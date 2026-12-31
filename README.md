# Photo Cull

Photo Cull is a web app with a portable GUI launcher for quickly browsing folders of photos, assigning ratings, and downloading selected files.

It is designed for fast culling workflows: run locally, work on a browser, and rate images directly from your own filesystem.

<a href="screen_1.png"><img src="screen_1.png" width="40%"></a> &nbsp;&nbsp; <a href="screen_2.png"><img src="screen_2.png" width="40%"></a>

## Functionality and Use

Photo Cull provides these core features:

- Directory tree browsing for photo folders.
- Image grid with configurable columns.
- Full-page viewer for focused inspection. It shows a screen-sized preview; click (or `Shift+Z`) zooms to 1:1 using the original file, drag or scroll to pan.
- Star ratings (1 to 5) plus rating removal.
- Profiles: several people can rate the same photos, each with their own ratings, and optionally see the average.
- Metadata display (date/time and EXIF summary when available).
- Sorting and grouping tools for faster review.
- Multi-selection and keyboard-first navigation.
- Rating and tag filters. The view is *sticky*: rating or tagging never moves or hides images by itself; a "View out of date" badge (or `V`) re-applies filters and sorting on demand.
- Custom tags (name + color), assignable by shortcut, with a tag filter in the top bar.
- Fully customizable keyboard shortcuts.
- Download selected files (single file or ZIP archive).

## Editions: Lite and AI

Photo Cull is released in two editions, built from the same code:

| | Lite (`PhotoCull-<os>.zip`) | AI (`PhotoCull-AI-<os>.zip`) |
|---|---|---|
| Culling, ratings, tags, viewer | yes | yes |
| Free-text photo search (any language) | no | yes |
| Find similar photos | no | yes |
| Tag suggestions learned from your tagging | no | yes |
| Face recognition with named profiles | no | yes |
| Size | ~25 MB | ~70-300 MB, plus a model downloaded on first use |

The AI edition adds a **Search** box, a **Similar** button and an **AI** dialog to the top bar (nothing AI-related is shown in the Lite edition).

- **Free-text search**: describe a photo in your own language ("una moto rossa", "a christmas scene", "two persons playing cards") and the photos of the current folder scope are ranked by relevance. Press `/` to jump to the search box. Leave the results with the blue badge in the top bar. Results are in relevance order; sorting and grouping are not applied.
- **Similar**: ranks the photos by visual similarity to the active (or full-page) photo, which is listed first. Shortcut: Shift+M.
- **Tag suggestions**: for each tag, a classifier is trained on the indexed photos that already have it (at least 3) and proposes more in the current folder scope. Press **Suggest** next to a tag in the *Tags* dialog, or use *Analyze all tags* in the *AI* dialog to see the number of candidates for every tag. In the review view select photos and press **Tag selected “name”** (adds the tag) or **Not “name”** (removes them from the suggestions, never proposed again for that tag); the usual tag shortcuts work too. Training takes about a second and nothing is stored but the rejections.
- **People (face recognition)**: *Manage ▾ → People…* opens the face dialog (Tags… and AI index… live in the same menu). *Detect faces* finds every face in the library (YuNet) and computes a 128-number signature for each (SFace), both from the OpenCV model zoo (Apache-2.0, ~40 MB downloaded on first use, run on the CPU, a few photos per second per core). Similar faces are put into **groups**; type a name next to a group and press *Assign* to create a **profile**. Every other face resembling a profile's confirmed faces is assigned to it automatically and flagged *to verify* (dashed border in the profile view), where you can *Confirm* or press *Not this person…* (that face is never matched to that profile again; you are then asked who it is, or can *Skip*); an *Undo* toast appears for a few seconds. A profile has **Candidates / Accepted / Rejected** tabs: *Candidates* are the faces still to check (confirming or rejecting a face moves it out of the list), *Accepted* lists the faces you confirmed (to catch wrong ones), *Rejected* lists the faces you excluded, where you can pick *It is this person* or *Forget rejection*. Profiles can be renamed, merged and deleted, and are listed by number of photos (most first) or by name; the **Person** filter follows the same order. Recognised people show as chips on the photos, and the **Person** filter in the top bar (or *Show photos* in a profile) lists a person's photos. To identify people without opening the dialog, select photos in the grid and press **Identify faces** (Shift+P). With a single photo you see its faces, numbered on the photo, click the one to name, or *Remove* a wrong name. If the person is in the photo but no face shows (seen from behind, face covered), type the name and press *Add without a face*; it appears as a removable chip (×) in the same dialog, works with several photos selected too, and other faces in the photo are ignored. With a single photo you can also name or remove faces; with several photos, the face that looks most like that person (the largest one, for a new person) is confirmed in each. Faces are stored in `.ratings.db` and small face thumbnails in `.faces/`.
- **Indexing**: open the *AI* dialog and start the index. The first time, the model is downloaded into `<data dir>/.models/`. Indexing runs in the background, can be stopped, and later runs only process new or changed photos. Vectors are stored in `.ratings.db`.
- **Models**: *NLLB-CLIP SigLIP base* (default with a GPU; 200 languages, best quality) or *XLM-Roberta ViT-B/32* (default on CPU; lighter, about 100 languages). Both are open ONNX exports from the Immich project, run with ONNX Runtime (no PyTorch).
- **GPU**: detected automatically (Windows: DirectML, any DirectX 12 GPU; Linux: CUDA 13 + cuDNN 9 must be installed, otherwise CPU; macOS: CoreML). Tick *Force CPU* in the dialog to disable it. As a rough guide, a mid-range GPU indexes ~50 photos/s, so 100k photos take about half an hour; a CPU is ~10x slower.

> **Which edition runs from source?** There is no option to choose it: `python photo_cull.py` and `python photo_cull_portable.py` run as the AI edition when the AI packages are installed in the Python environment you use, and as the Lite edition otherwise.
>
> - AI: `pip install -r requirements-ai.txt`
> - Lite: `pip install -r requirements.txt` only
>
> If the top bar shows the **Search** box, you are running the AI edition.

Executables are built as Lite unless you pass `ai`. Build them with `build_windows_exe.bat [ai]`, `./build_linux.sh [ai]` or `./build_mac.sh [ai]`. The release workflow publishes both editions.

### Typical workflow

1. Start Photo Cull and choose the folder containing your photos.
2. Browse folders in the sidebar.
3. Select photos and assign ratings.
4. Re-sort or group by name/date to review batches.
5. Download selected keepers if needed.


### Keyboard shorcuts

In addition to using a mouse/touch on the interface, almost any function in the application can be controlled through keyboard shortcuts, allowing for a faster and more efficient workflow without leaving the keyboard.

Shortcuts are listed in the help box, which is shown pressing the `?` key or clicking the "?" button in the top bar.

Every shortcut except navigation keys (arrows, Home/End, Tab, Enter, Escape) can be rebound: press `K` or use *Customize shortcuts* in the help box. Bindings and view preferences are stored in the data directory's database, so they follow your profile across browsers. The theme is the exception: each browser remembers its own for each profile, so your phone and your computer can differ. A shortcut can be bound in a given context (grid or full-page view); assigning a key that is already in use asks for confirmation first. Tags are created in the *Tags* dialog (`M`); each tag gets a "toggle tag" action you can bind to any key in the shortcuts dialog.

### Profiles

Each profile has its own ratings, shortcuts and view preferences; tags, people and the AI index are shared by everybody. Open *Manage ▾ → Profiles…* to add, rename or delete profiles and to switch between them. With a single profile, the top bar shows nothing about profiles; with more, it shows the current one, and each browser remembers its choice (a new browser asks who is rating).

You always see your own ratings, and filters and sorting use them. Turn on **Average** in the top bar (Shift+E) to also show the average over every profile that rated the photo, with the number of ratings, e.g. `Ø 3.7 (3)`. Ratings given by others while you work appear when the folder is reloaded.

Profiles have **no password**: they keep ratings apart, they don't protect them. To let other computers in, start Photo Cull with `--host 0.0.0.0` (with Docker, remove `127.0.0.1:` from the port in `docker-compose.yml`), and only on a network you trust: anyone who can reach the page can see and download all the photos and use any profile.

A database from an earlier version is converted at the first start: its ratings go to a profile named *Default*, and a copy of the old file is kept as `.ratings.before-profiles.db`. Earlier versions can't rate photos on a converted database.

### On a phone or tablet

Touch devices and narrow windows get a compact interface. Start Photo Cull with `--host 0.0.0.0` and open `http://<address of the computer>:12121` on the phone, connected to the same network. Read the warning in [Profiles](#profiles) first: there is no password.

- **Grid**: tap a photo to open it. Long-press to start selecting, then tap to add or remove photos; long-press another photo to select everything in between. Pinch to change the number of columns.
- **Full-page view**: swipe left or right to change photo and down to close, pinch or double-tap to zoom, tap to hide the controls.
- **Rating bar**: the stars rate the open photo or the selected ones; tap the current rating again to remove it. *More* has tags, download and, in the AI edition, face identification and similar photos.
- **☰** opens the folders and **Options** has everything else from the top bar. The back button closes whatever is open.

### Install as an app

Photo Cull can be installed from the browser: it gets its own icon and opens in its own window, without the browser's bars. Use *Manage ▾ → Install app…* (on a phone, *Options → Install app…*).

The installed app is a window on the Photo Cull server, so the server must be running; if it isn't, the app says so and opens as soon as it answers. The app is tied to the address it was installed from, including the port.

- **On the computer that runs Photo Cull**: open `http://127.0.0.1:12121` in Chrome or Edge and install. In Safari on a Mac, use *File → Add to Dock*.
- **iPhone and iPad**: open the address of the computer in Safari, then *Share → Add to Home Screen*.
- **Android, and other computers**: Chrome and Edge only install from an `https` address. With plain `http` you get a shortcut that opens in the browser. One way to get `https` without opening Photo Cull to the whole network is [Tailscale](https://tailscale.com/kb/1242/tailscale-serve): install it on the computer and on the phone, run `tailscale serve --bg 12121` on the computer, and open the `https://….ts.net` address it prints. Photo Cull can then keep its default host. Any other reverse proxy with a certificate your phone trusts works too.

### Data storage

Photo Cull stores app data outside your original photo files:

- `.ratings.db`: SQLite database of profiles, ratings, tags and cached metadata.
- `.cache/`: generated JPEG thumbnails.
- `.models/`: AI edition only, the downloaded search and face models.
- `.faces/`: AI edition only, cached face thumbnails.
- `.previews/`: screen-sized JPEGs shown in the full-page viewer (created on demand, capped at 2 GB, least recently used are evicted first).

By default, storage location depends on how you launch the app:

- `photo_cull.py`: current working directory unless `--data-dir` is set.
- `photo_cull_portable.py`: executable directory unless changed in startup dialog or with `--data-dir`.

## Running Photo Cull

Photo Cull can be run from source or you can download a **self-contained, portable executable** from the [releases](releases).

To run from source, follow this steps:

* Clone this repository or download the zip archive.

* Install dependencies

  ```bash
  pip install -r requirements.txt      # Lite edition
  pip install -r requirements-ai.txt   # or: AI edition (includes the Lite requirements)
  ```

  The installed packages decide which edition runs, see [Editions](#editions-lite-and-ai).

* Run from Python script (direct server mode)

    ```bash
    python photo_cull.py <photo_directory>
    ```

    Example:

    ```bash
    python photo_cull.py "D:/Pictures"
    ```

    Available options:

    - `--data-dir <path>`: where `.ratings.db` and `.cache` are stored (default: current working directory).
    - `--host <host>`: server host (default: `127.0.0.1`).
    - `--port <port>`: server port (default: `12121`).

    Example with options:

    ```bash
    python photo_cull.py "D:/Pictures" --data-dir "D:/PhotoCullData" --host 127.0.0.1 --port 12121
    ```

    Then open:

    - `http://127.0.0.1:12121`

* Run portable launcher

    ```bash
    python photo_cull_portable.py
    ```

    What it does:

    - Opens a startup dialog to choose photo directory and data directory. 
    
    ![Photo Cull start dialog](windows_start.png)

    - Starts a local CherryPy server.

    ![Photo Cull running dialog](windows_run.png)

    - Opens your default browser automatically.
    - Offers recent photo/data directory pairs and remembers up to ten configurations in `~/.photocull/state.json`.

    Optional arguments:

    - positional `directory`: initial photo directory.
    - `--data-dir <path>`: data directory override.
    - `--host <host>`: bind host (default: `127.0.0.1`).
    - `--port <port>`: preferred port (default: `12121`, auto-falls back if busy).

    Example:

    ```bash
    python photo_cull_portable.py "D:/Pictures" --data-dir "D:/PhotoCullData" --port 13000
    ```

## Running with Docker

Put your photos in the `photo` folder of this repository, start Photo Cull and open `http://127.0.0.1:12653`:

```bash
docker compose up -d --build
```

Optional settings, in a `.env` file next to `docker-compose.yml`:

- `PHOTO_DIR`: another folder with your photos, e.g. `D:/Pictures` (default: `./photo`).
- `PORT`: port on the host (default: `12653`).
- `EDITION`: `ai` (default) or `lite`. Run the command above again after changing it.

The AI edition runs on the CPU by default. To use an NVIDIA GPU, start it with:

```bash
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d --build
```

This needs a driver that supports CUDA 13 (version 580 or later) and, on Linux, the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html); on Windows, Docker Desktop with the WSL 2 backend. The image is several GB larger. The *AI* dialog shows the device in use. Other GPUs are not supported in Docker.

The photo folder is mounted read-only. Ratings, tags, thumbnails and models are kept in the `data` folder of this repository. Don't run another copy of Photo Cull on that folder while the container is running.

The port is published on `127.0.0.1` only, because Photo Cull has no login. The app runs in the container as the user who owns the `data` folder, normally you, so that user must be able to read the photos. With Docker Desktop, changes made to the photo folder on the host may not be detected live; reload the page to see them.

## Build portable executable

Use the build script for your platform:

**Windows:**

```bat
build_windows_exe.bat
```

Output: `dist\PhotoCull.exe`

**Linux** (requires tkinter, e.g. `sudo apt install python3-tk` on Debian/Ubuntu):

```bash
bash build_linux.sh
```

Output: `dist/PhotoCull`

**macOS:**

```bash
bash build_mac.sh
```

Output: `dist/PhotoCull.app`

## License

© 2026 Andrea Esuli

[BSD 3-Clause License](LICENSE).

### AI edition: third-party models and libraries

The AI edition downloads these models on first use (they are not part of this repository or of the executables). Each keeps its own license, also listed in the help panel (`?`):

| Model | Used for | License |
|---|---|---|
| [NLLB-CLIP SigLIP base](https://huggingface.co/visheratin/nllb-clip-base-siglip) (Visheratin; ONNX export by Immich) | search, similar photos, tag suggestions (default with a GPU) | **CC BY-NC 4.0: non-commercial use only** |
| [CLIP ViT-B/32 XLM-Roberta base, LAION-5B](https://huggingface.co/laion/CLIP-ViT-B-32-xlm-roberta-base-laion5B-s13B-b90k) (OpenCLIP / LAION; ONNX export by Immich) | same, light model (default on CPU) | MIT |
| [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) (Shiqi Yu, OpenCV Zoo) | face detection | MIT |
| [SFace](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface) (Zhong et al., OpenCV Zoo) | face recognition | Apache-2.0 |

For commercial use pick the XLM-Roberta model in the *AI* dialog. The libraries bundled in the AI executables are ONNX Runtime (MIT), OpenCV (Apache-2.0), NumPy (BSD-3-Clause) and Hugging Face Tokenizers (Apache-2.0). Note that the models' training data (LAION-5B and others) may carry its own terms.

## Tests

```
python tests/run.py                 # backend unit tests + browser tests on synthetic photos
python tests/run.py zoom viewer     # selected suites (backend, features, profiles, ai, viewer, zoom, mobile, install, grid, perf)
python tests/run.py --large 20000   # grid suite and a timing report with 20,000 images
```

The browser suites drive headless Edge/Chrome through the DevTools protocol and need Node 22+ (set `BROWSER=<path>` to pick a browser). Test photos are generated in a temporary folder, so nothing in your library is touched.
