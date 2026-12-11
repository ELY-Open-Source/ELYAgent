"""Find a StatusNotifierItem's IconPixmap shape (scaled to 8-32 px) in a panel screenshot; exit 1 unless it is in <after> and not in <before>.

usage: python scripts/exp7-iconmatch.py <before.png> <after.png> <pixmap.json>
<pixmap.json> is `busctl -j get-property ... IconPixmap` output: ARGB32 entries in network byte order.
"""
import json
import sys

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
from PIL import Image

FOUND = 0.05
CONTRAST = 80.0


def masks(path):
    for w, h, data in json.load(open(path))["data"]:
        alpha = Image.fromarray(np.array(data, dtype=np.uint8).reshape(h, w, 4)[..., 0])
        for side in range(8, 33):
            yield w, side, np.asarray(alpha.resize((side, side), Image.BOX)) > 96


def best(shot, pixmap):
    lum = np.asarray(Image.open(shot).convert("L"), dtype=np.float32)
    top = (1.0, None)
    for src, side, mask in masks(pixmap):
        if side > min(lum.shape) or mask.all() or not mask.any():
            continue
        win = sliding_window_view(lum, (side, side))
        fg, bg = win[..., mask].mean(axis=-1), win[..., ~mask].mean(axis=-1)
        miss = ((win > ((fg + bg) / 2)[..., None, None]) != mask).mean(axis=(-1, -2))
        miss[np.abs(fg - bg) < CONTRAST] = 1.0
        y, x = np.unravel_index(np.argmin(miss), miss.shape)
        if miss[y, x] < top[0]:
            top = (float(miss[y, x]), {"x": int(x), "y": int(y), "side": side, "pixmap": src})
    return top


def main():
    before, after, pixmap = sys.argv[1:4]
    b, a = best(before, pixmap), best(after, pixmap)
    print(f"before_miss={b[0]:.3f} {b[1]} after_miss={a[0]:.3f} {a[1]}")
    sys.exit(0 if a[0] <= FOUND < b[0] else f"icon shape miss before={b[0]:.3f} after={a[0]:.3f}, need after<={FOUND}<before")


if __name__ == "__main__":
    main()
