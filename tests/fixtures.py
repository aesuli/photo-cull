"""Synthetic photo folders for the tests (Pillow only, no external data)."""
import os
import random
import shutil
from pathlib import Path

from PIL import Image


def _noise_image(size, seed):
    """A detailed (hard to compress) picture: low-res colour noise scaled up."""
    rnd = random.Random(seed)
    small = Image.frombytes("RGB", (size[0] // 10, size[1] // 10), bytes(rnd.getrandbits(8) for _ in range((size[0] // 10) * (size[1] // 10) * 3)))
    return small.resize(size, Image.BICUBIC)


def make_basic(root: Path):
    """Four small files: a.jpg, b.jpg, c.png and sub/d.jpg."""
    root.mkdir(parents=True, exist_ok=True)
    (root / "sub").mkdir(exist_ok=True)
    for i, rel in enumerate(["a.jpg", "b.jpg", "c.png", "sub/d.jpg"]):
        Image.new("RGB", (320, 240), (40 * i + 20, 90, 200 - 40 * i)).save(root / rel)


def make_viewer(root: Path, count=12, size=(3000, 2000)):
    """Photos larger than the smallest preview bucket (1600), named img00.jpg ..."""
    root.mkdir(parents=True, exist_ok=True)
    for i in range(count):
        _noise_image(size, i).save(root / f"img{i:02d}.jpg", quality=92)


def make_grid(root: Path, count):
    """`count` tiny JPEGs in one folder, named img00000.jpg ... (cheap: one file copied)."""
    root.mkdir(parents=True, exist_ok=True)
    template = root / "_template.jpg"
    Image.new("RGB", (64, 48), (120, 160, 90)).save(template)
    for i in range(count):
        shutil.copyfile(template, root / f"img{i:05d}.jpg")
    template.unlink()
