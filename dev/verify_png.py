"""Decode every PNG the plugin encoder produced and compare with the raw source."""
import os
import sys

import numpy as np
from PIL import Image

D = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "demo")
fails = 0

if not os.path.exists(os.path.join(D, "_test_rgb.png")):
    print("missing encoder fixtures — run `node dev/test.cjs` first")
    sys.exit(2)


def check(png_name, raw_name, mode):
    global fails
    im = Image.open(os.path.join(D, png_name))
    im.load()
    got = np.array(im)
    want = np.fromfile(os.path.join(D, raw_name), dtype=np.uint8).reshape(im.height, im.width, mode)
    if got.shape != want.shape:
        print(f"  FAIL {png_name}: shape {got.shape} != {want.shape}")
        fails += 1
        return
    diff = np.abs(got.astype(int) - want.astype(int)).max()
    ok = diff == 0
    print(f"  {'ok  ' if ok else 'FAIL'} {png_name}  {im.size[0]}x{im.size[1]} {im.mode}  maxDiff={diff}")
    if not ok:
        fails += 1


check("_test_rgb.png", "_test_rgb.raw", 3)
check("_test_rgba.png", "_test_rgba.raw", 4)
check("_test_big.png", "_test_big.raw", 3)

# the panel preview: valid PNG, right size, real content
im = Image.open(os.path.join(D, "_panel_preview.png"))
im.load()
arr = np.array(im.convert("RGB")).astype(int)
uniq = len(np.unique(arr.reshape(-1, 3), axis=0))
print(f"  {'ok  ' if (im.size[0] == 120 and uniq > 50) else 'FAIL'} _panel_preview.png {im.size} colours={uniq}")
if not (im.size[0] == 120 and uniq > 50):
    fails += 1

print("\nPNG verification:", "all good" if fails == 0 else f"{fails} failure(s)")
sys.exit(1 if fails else 0)
