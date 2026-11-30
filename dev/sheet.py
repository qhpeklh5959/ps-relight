"""Compose labelled before/after sheets for the README."""
import os
import sys

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
D = os.path.join(HERE, "..", "demo")

CJK_CANDIDATES = [
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
]


def font(size):
    for p in CJK_CANDIDATES:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size, index=0)
            except Exception:
                try:
                    return ImageFont.truetype(p, size)
                except Exception:
                    continue
    return ImageFont.load_default()


def sheet(items, out_name, panel_w=480, pad=14, title_h=34, cap_h=52):
    imgs = []
    for path, title, caption in items:
        im = Image.open(os.path.join(D, path)).convert("RGB")
        h = round(panel_w * im.height / im.width)
        imgs.append((im.resize((panel_w, h), Image.LANCZOS), title, caption))
    ph = max(i[0].height for i in imgs)
    W = len(imgs) * panel_w + (len(imgs) + 1) * pad
    H = title_h + ph + cap_h + pad * 2
    canvas = Image.new("RGB", (W, H), (24, 26, 30))
    draw = ImageDraw.Draw(canvas)
    f_title = font(19)
    f_cap = font(15)
    for idx, (im, title, caption) in enumerate(imgs):
        x = pad + idx * (panel_w + pad)
        y = pad
        canvas.paste(im, (x, y))
        draw.rectangle([x, y, x + panel_w - 1, y + im.height - 1], outline=(58, 63, 71))
        draw.text((x + 2, y + 6), title, font=f_title, fill=(238, 240, 244))
        draw.text((x + 2, y + im.height + 8), caption, font=f_cap, fill=(150, 156, 166))
    canvas.save(os.path.join(D, out_name))
    print("wrote", out_name, canvas.size)


sheet(
    [
        ("demo_before.png", "原图", "合成场景 · 光源来自左上 · 5600K"),
        ("demo_warm.png", "暖光 · 右上", "方位 48° · 仰角 34° · 3800K · 强度 115%"),
        ("demo_cool.png", "冷光 · 左侧", "方位 236° · 仰角 24° · 8600K · 强度 122%"),
    ],
    "demo_relight.png",
)
