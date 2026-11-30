"""
Synthetic test scene with *known* geometry: a bas-relief "face" height field.

Shading is produced from the true normals of the height field, so a relight can
be compared against a ground-truth render with a different light. Writes raw
RGB buffers (and PNGs for humans) into ../demo.
"""
import json
import os

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "demo")
os.makedirs(OUT, exist_ok=True)

W, H = 720, 880


def srgb_encode(lin):
    lin = np.clip(lin, 0.0, 1.0)
    s = np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * np.power(lin, 1 / 2.4) - 0.055)
    return (np.clip(s, 0, 1) * 255.0 + 0.5).astype(np.uint8)


def light_dir(az_deg, el_deg):
    az, el = np.deg2rad(az_deg), np.deg2rad(el_deg)
    return np.array([np.sin(az) * np.cos(el), -np.cos(az) * np.cos(el), np.sin(el)])


def normals_from_height(h, scale):
    dhdy, dhdx = np.gradient(h)
    n = np.stack([-dhdx * scale, -dhdy * scale, np.ones_like(h)], axis=-1)
    return n / np.linalg.norm(n, axis=-1, keepdims=True)


def gauss(X, Y, cx, cy, sx, sy, amp, rot=0.0):
    c, s = np.cos(rot), np.sin(rot)
    xr = (X - cx) * c + (Y - cy) * s
    yr = -(X - cx) * s + (Y - cy) * c
    return amp * np.exp(-(xr ** 2 / (2 * sx ** 2) + yr ** 2 / (2 * sy ** 2)))


def build_height(seed=7):
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:H, 0:W]
    X = (xx / W) * 2 - 1
    Y = ((yy / H) * 2 - 1) * (H / W)

    h = np.zeros((H, W))
    h += gauss(X, Y, 0.0, 0.02, 0.40, 0.50, 1.00)
    h += gauss(X, Y, 0.0, 0.02, 0.40, 0.50, -0.10)
    h += gauss(X, Y, 0.0, -0.30, 0.30, 0.16, 0.30)      # forehead
    h += gauss(X, Y, 0.0, -0.14, 0.26, 0.045, 0.10)     # brow ridge
    h += gauss(X, Y, -0.155, -0.09, 0.085, 0.055, -0.11)
    h += gauss(X, Y, 0.155, -0.09, 0.085, 0.055, -0.11)
    h += gauss(X, Y, 0.0, -0.03, 0.035, 0.17, 0.26)     # nose bridge
    h += gauss(X, Y, 0.0, 0.06, 0.065, 0.045, 0.20)     # nose tip
    h += gauss(X, Y, -0.235, 0.10, 0.12, 0.12, 0.16)    # cheeks
    h += gauss(X, Y, 0.235, 0.10, 0.12, 0.12, 0.16)
    h += gauss(X, Y, 0.0, 0.235, 0.14, 0.035, 0.09)
    h += gauss(X, Y, 0.0, 0.285, 0.13, 0.03, 0.07)
    h += gauss(X, Y, 0.0, 0.40, 0.13, 0.09, 0.13)
    h += gauss(X, Y, -0.30, -0.02, 0.02, 0.20, 0.05)    # temple edges
    h += gauss(X, Y, 0.30, -0.02, 0.02, 0.20, 0.05)

    noise = rng.normal(0, 1, (H, W))
    k = 6
    ker = np.exp(-0.5 * (np.arange(-k, k + 1) / (k / 2.2)) ** 2)
    ker /= ker.sum()
    noise = np.apply_along_axis(lambda r: np.convolve(r, ker, mode="same"), 1, noise)
    noise = np.apply_along_axis(lambda c: np.convolve(c, ker, mode="same"), 0, noise)
    mask_head = 1.0 / (1.0 + np.exp(-(1.02 - np.sqrt((X / 0.46) ** 2 + (Y / 0.56) ** 2)) * 18))
    h = h + noise * 0.004 * mask_head
    return h, mask_head


def render(h, mask_head, az, el, key=1.0, ambient=0.16):
    n = normals_from_height(h * 42.0, 2.6 * max(W, H) / 900.0)
    L = light_dir(az, el)
    ndl = np.clip(n @ L, 0, None)
    hlf = L + np.array([0.0, 0.0, 1.0])
    hlf /= np.linalg.norm(hlf)
    ndh = np.clip(n @ hlf, 0, None)
    spec = 0.10 * np.power(ndh, 40)

    yy, xx = np.mgrid[0:H, 0:W]
    X = (xx / W) * 2 - 1
    Y = ((yy / H) * 2 - 1) * (H / W)

    tint = np.array([1.0, 0.87, 0.79])
    mottle = 0.92 + 0.14 * np.sin(X * 6.3 + 1.3) * np.sin(Y * 4.7 - 0.7)
    albedo = np.stack([tint[0] * mottle, tint[1] * mottle, tint[2] * mottle], axis=-1) * 0.80
    ao = 0.78 + 0.22 * np.clip(h / 0.55, 0, 1)

    bg = np.array([0.05, 0.053, 0.06])
    body = albedo * (ambient + key * ndl)[..., None] * ao[..., None] + spec[..., None] * 0.8
    img = body * mask_head[..., None] + bg * (1 - mask_head[..., None])
    return srgb_encode(img)


def save_ndl(name, ndl):
    ndl.astype(np.float32).tofile(os.path.join(OUT, name + ".f32"))


def save(name, rgb):
    Image.fromarray(rgb).save(os.path.join(OUT, name + ".png"))
    rgb.astype(np.uint8).tofile(os.path.join(OUT, name + ".raw"))


def main():
    write_product()
    write_still()
    h, mask = build_height()
    save("relief_in", render(h, mask, 315, 40))
    save("relief_truth45", render(h, mask, 45, 40))
    save("relief_truth180", render(h, mask, 180, 35))
    n = normals_from_height(h * 42.0, 2.6 * max(W, H) / 900.0)
    d = h - h.min()
    d = d / max(d.max(), 1e-6)
    d.astype(np.float32).tofile(os.path.join(OUT, "relief_depth.raw"))
    slopes = np.stack([n[..., 0] / n[..., 2], n[..., 1] / n[..., 2]], axis=-1)
    slopes.astype(np.float32).tofile(os.path.join(OUT, "relief_normals.raw"))
    save_ndl("relief_ndl315", np.clip(n @ light_dir(315, 40), 0, None))
    save_ndl("relief_ndl45", np.clip(n @ light_dir(45, 40), 0, None))
    np.save(os.path.join(OUT, "relief_height.npy"), h.astype(np.float32))
    mask.astype(np.float32).tofile(os.path.join(OUT, "relief_mask.raw"))
    with open(os.path.join(OUT, "relief_meta.json"), "w") as f:
        json.dump({"w": W, "h": H, "source": {"az": 315, "el": 40}, "targets": [[45, 40], [180, 35]]}, f)
    print("relief scene written", W, "x", H)



# --------------------------------------------------------------------------
# still life: three spheres on a plane, hard shadows, for the README demo
# --------------------------------------------------------------------------

SW, SH = 900, 660


def build_still(light_az=315, light_el=35, key=1.0, ambient=0.055):
    L = light_dir(light_az, light_el)
    half = L + np.array([0.0, 0.0, 1.0])
    half = half / np.linalg.norm(half)

    spheres = [
        (-0.95, 0.02, 0.62, np.array([0.78, 0.26, 0.20])),
        (0.06, -0.16, 0.80, np.array([0.86, 0.78, 0.66])),
        (1.08, 0.10, 0.50, np.array([0.20, 0.46, 0.52])),
    ]

    yy, xx = np.mgrid[0:SH, 0:SW]
    px = (xx / SW) * 2 - 1
    py = -((yy / SH) * 2 - 1)
    aspect = SW / SH
    px = px * 2.3
    py = py * 2.3 / aspect

    nrm = np.zeros((SH, SW, 3))
    albedo = np.zeros((SH, SW, 3))
    zz = np.zeros((SH, SW))
    hit_sph = np.zeros((SH, SW), dtype=bool)

    # plane texture
    tex = 0.5 + 0.5 * np.sin(px * 9.0 + np.sin(py * 7.0) * 0.8) * np.sin(py * 8.0 - 1.0)
    plane_albedo = np.stack([0.46 + 0.10 * tex, 0.40 + 0.09 * tex, 0.36 + 0.08 * tex], axis=-1)
    albedo[:] = plane_albedo
    nrm[:] = np.array([0.0, 0.0, 1.0])
    zz[:] = 0.0

    # spheres (painter's order by depth is not needed: nearest hit wins)
    for cx, cy, r, col in spheres:
        ox = px - cx
        oy = py - cy
        b = ox * ox + oy * oy
        disc = b - (r * r - r * r)  # z = r plane... use sphere centre z = r
        # solve (ox^2 + oy^2 + (z-r)^2 = r^2) with ray along +z from camera at z=6
        cz = r
        disc = r * r - (ox * ox + oy * oy)
        m = disc > 0
        zhit = cz + np.sqrt(np.maximum(disc, 0.0))
        closer = m & ((~hit_sph) | (zhit > zz + 1e-6))
        if np.any(closer):
            nxt = np.stack([ox / r, oy / r, (zhit - cz) / r], axis=-1)
            nrm[closer] = nxt[closer]
            zz[closer] = zhit[closer]
            mott = 0.94 + 0.06 * np.sin(px * 21.0) * np.sin(py * 19.0)
            al = np.stack([col[0] * mott, col[1] * mott, col[2] * mott], axis=-1)
            albedo[closer] = al[closer]
            hit_sph = hit_sph | closer

    # shadow test: march toward the light, check sphere intersections analytically
    shadow = np.zeros((SH, SW), dtype=bool)
    for cx, cy, r, _col in spheres:
        # point on surface (x, y, z); ray p + t*L
        dz = zz
        ox = px - cx
        oy = py - cy
        oz = dz - r
        b = ox * L[0] + oy * L[1] + oz * L[2]
        c = ox * ox + oy * oy + oz * oz - r * r
        disc = b * b - c
        t = -b - np.sqrt(np.maximum(disc, 0.0))
        shadow |= (disc > 0) & (t > 1e-3)

    ndl = np.clip(np.sum(nrm * L, axis=-1), 0, None)
    ndh = np.clip(np.sum(nrm * half, axis=-1), 0, None)
    spec = 0.35 * np.power(ndh, 60)

    # cheap contact darkening near the plane under the spheres
    ao = np.ones((SH, SW))
    for cx, cy, r, _c in spheres:
        d = np.sqrt((px - cx) ** 2 + (py - cy) ** 2)
        ao *= 1 - 0.45 * np.exp(-((np.maximum(d - r * 0.7, 0) / (r * 0.75)) ** 2))

    lit = np.where(shadow, 0.0, 1.0)
    shade = (ambient + key * ndl * lit)[..., None]
    img = albedo * shade * ao[..., None] + (spec * lit)[..., None] * 0.9
    # gentle vignette
    rr = np.sqrt((px / 2.3) ** 2 + (py / 2.3) ** 2)
    img *= (1.0 - 0.18 * np.clip(rr, 0, 1) ** 2)[..., None]
    return srgb_encode(img)


def write_still():
    for az, name in [(315, "still_in"), (45, "still_truth45")]:
        rgb = build_still(light_az=az)
        save(name, rgb)
    print("still life written", SW, "x", SH)



# --------------------------------------------------------------------------
# product shot: two spheres on a seamless backdrop (the archetypal convex
# subject, which is where shape-from-shading is at its best)
# --------------------------------------------------------------------------

PW, PH = 960, 720


def build_product(light_az=315, light_el=38, ambient=0.10, key=1.0):
    L = light_dir(light_az, light_el)
    hlf = L + np.array([0.0, 0.0, 1.0])
    hlf /= np.linalg.norm(hlf)

    yy, xx = np.mgrid[0:PH, 0:PW]
    px = (xx / PW) * 2 - 1
    py = -((yy / PH) * 2 - 1)
    px = px * 2.5
    py = py * 2.5 * PH / PW

    # seamless studio backdrop: soft vertical gradient plus a light pool
    pool = np.exp(-(((px - 0.15) ** 2 + (py - 0.25) ** 2) / 3.2))
    bg = 0.030 + 0.018 * pool + 0.010 * (1 - (yy / PH))
    img = np.stack([bg * 0.98, bg * 1.0, bg * 1.06], axis=-1)

    spheres = [
        (-0.62, -0.16, 0.84, np.array([0.90, 0.85, 0.76]), 0.18, 26),
        (0.66, 0.04, 0.56, np.array([0.62, 0.12, 0.10]), 0.65, 90),
    ]
    for cx, cy, r, alb, spec, shin in spheres:
        ox = px - cx
        oy = py - cy
        d2 = ox * ox + oy * oy
        m = d2 < r * r
        if not np.any(m):
            continue
        dz = np.sqrt(np.maximum(1 - d2 / (r * r), 0))
        nx = ox / r
        ny = oy / r
        nz = dz
        ndl = np.clip(nx * L[0] + ny * L[1] + nz * L[2], 0, None)
        ndh = np.clip(nx * hlf[0] + ny * hlf[1] + nz * hlf[2], 0, None)
        sp = spec * np.power(ndh, shin)
        # subtle brushing/texture on the albedo so the relight has detail to keep
        mott = 0.97 + 0.03 * np.sin(px * 40 + py * 7) * np.sin(py * 33)
        shade = (ambient + key * ndl)[..., None]
        col = alb[None, None, :] * mott[..., None] * shade + sp[..., None]
        img = np.where(m[..., None], col, img)
        # soft contact darkening on the backdrop
        ring = np.exp(-((np.sqrt(d2) - r) / (r * 0.55)) ** 2) * 0.5
        img = np.where(m[..., None], img, img * (1 - ring[..., None] * 0.6))

    rr = np.sqrt((px / 2.5) ** 2 + (py / 2.5) ** 2)
    img *= (1.0 - 0.22 * np.clip(rr, 0, 1) ** 2)[..., None]
    return srgb_encode(img)


def write_product():
    for az, name in [(315, "product_in"), (45, "product_truth45")]:
        save(name, build_product(light_az=az))
    print("product shot written", PW, "x", PH)


if __name__ == "__main__":
    main()
