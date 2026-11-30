"""Synthetic 'bust' with known material regions, to check the auto classifier."""
import os

import numpy as np
from PIL import Image

D = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "demo")
os.makedirs(D, exist_ok=True)
W, H = 480, 400


def srgb(lin):
    lin = np.clip(lin, 0, 1)
    s = np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * np.power(lin, 1 / 2.4) - 0.055)
    return (s * 255 + 0.5).astype(np.uint8)


yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)
region = np.zeros((H, W), dtype=np.uint8)  # 0 bg, 1 skin, 2 hair, 3 fabric

img = np.zeros((H, W, 3))
img[:] = (0.10, 0.10, 0.11)

# ---- shirt (fabric with folds) ----
shirt = (yy > 250) & (np.abs(xx - W / 2) < 150 + (yy - 250) * 0.35)
fold = 0.5 + 0.5 * np.sin((xx / W) * 26 + (yy / H) * 4)
shield = np.where(shirt, 1.0, 0.0)
fabric = np.stack([
    (0.34 + 0.14 * fold) * 0.9,
    (0.40 + 0.14 * fold) * 0.9,
    (0.55 + 0.12 * fold) * 0.9,
], axis=-1)
img = np.where(shirt[..., None], fabric, img)
region[shirt] = 3

# ---- hair mass ----
hx = (xx - W / 2) / 110.0
hy = (yy - 170) / 125.0
hair_mask = (hx * hx + hy * hy < 1.0)
strand = 0.5 + 0.5 * np.sin((xx / W) * 240 + (yy / H) * 6.0)
hair = np.stack([
    (0.13 + 0.10 * strand) * (0.7 + 0.3 * (1 - hy)),
    (0.09 + 0.07 * strand) * (0.7 + 0.3 * (1 - hy)),
    (0.07 + 0.06 * strand) * (0.7 + 0.3 * (1 - hy)),
], axis=-1)
img = np.where(hair_mask[..., None], hair, img)
region[hair_mask] = 2

# ---- face (skin) ----
fx = (xx - W / 2) / 62.0
fy = (yy - 205) / 78.0
face = (fx * fx + fy * fy < 1.0) & (yy > 150)
mott = 0.97 + 0.03 * np.sin(xx * 0.9) * np.sin(yy * 0.7)
skin = np.stack([
    0.86 * mott * (0.85 + 0.15 * np.cos(fy)),
    0.66 * mott * (0.85 + 0.15 * np.cos(fy)),
    0.56 * mott * (0.85 + 0.15 * np.cos(fy)),
], axis=-1)
img = np.where(face[..., None], skin, img)
region[face] = 1

over = img + np.random.default_rng(3).normal(0, 0.012, img.shape)
rgb = srgb(over)
Image.fromarray(rgb).save(os.path.join(D, "mat_scene.png"))
rgb.astype(np.uint8).tofile(os.path.join(D, "mat_scene.raw"))
region.tofile(os.path.join(D, "mat_scene_region.raw"))
print("wrote mat_scene", W, "x", H, "region counts", np.bincount(region.ravel()))
