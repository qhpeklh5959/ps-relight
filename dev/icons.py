"""Panel icons: a lit sphere, matching the widget in the panel."""
import os

import numpy as np
from PIL import Image

D = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "relight-plugin", "icons")


def make(size):
    ss = 4  # supersample
    n = size * ss
    yy, xx = np.mgrid[0:n, 0:n]
    cx = cy = (n - 1) / 2.0
    r = n * 0.44
    dx = (xx - cx) / r
    dy = (yy - cy) / r
    d2 = dx * dx + dy * dy

    # light from the upper left, 45 degrees
    L = np.array([-0.5, -0.5, 0.71])
    nz = np.sqrt(np.clip(1 - d2, 0, 1))
    ndl = np.clip(dx * L[0] + dy * L[1] + nz * L[2], 0, None)

    rim = np.clip(1 - nz, 0, 1) ** 3
    # warm key light + cool rim, on a dark disc
    base = np.array([0.86, 0.79, 0.70])
    warm = np.array([1.0, 0.83, 0.55])
    cool = np.array([0.45, 0.60, 0.85])
    lin = base[None, None, :] * (0.08 + 0.95 * ndl[..., None])
    lin = lin + warm[None, None, :] * (ndl[..., None] ** 6) * 0.5
    lin = lin + cool[None, None, :] * rim[..., None] * 0.35

    spec = np.exp(-(((dx + 0.34) ** 2 + (dy + 0.36) ** 2) / 0.035))
    lin = lin + spec[..., None] * 0.9

    srgb = np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * np.power(np.clip(lin, 0, 1), 1 / 2.4) - 0.055)
    rgb = (np.clip(srgb, 0, 1) * 255 + 0.5).astype(np.uint8)

    alpha = np.clip((1 - d2) * r * 0.55, 0, 1)  # soft edge
    out = np.dstack([rgb, (alpha * 255).astype(np.uint8)])
    im = Image.fromarray(out, "RGBA").resize((size, size), Image.LANCZOS)
    return im


os.makedirs(D, exist_ok=True)
make(23).save(os.path.join(D, "panel.png"))
make(46).save(os.path.join(D, "panel@2x.png"))
make(128).save(os.path.join(D, "icon-128.png"))
print("icons written:", os.listdir(D))
