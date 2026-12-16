"""Draws Ely's app icons from one orthographic mark: desktop, iOS (opaque), Android adaptive layers."""
import math
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ASSETS = Path(__file__).resolve().parent.parent / "assets"
SS = 4
S = 1024 * SS
INK = (17, 17, 17)
INK_TOP = (30, 30, 29)
PAPER = (247, 246, 242)
ACCENT = (255, 68, 0)
HATCH = (136, 134, 125)


def squircle(box, n=5.0, steps=720):
    x0, y0, x1, y1 = box
    rx, ry = (x1 - x0) / 2, (y1 - y0) / 2
    cx, cy = x0 + rx, y0 + ry
    pts = []
    for i in range(steps):
        t = 2 * math.pi * i / steps
        c, s = math.cos(t), math.sin(t)
        pts.append((cx + math.copysign(abs(c) ** (2 / n), c) * rx, cy + math.copysign(abs(s) ** (2 / n), s) * ry))
    return pts


def mark(draw, cx, cy, h, paper, accent):
    """The E: a square bracket open to the right, its middle bar cut from the spine and ending in a cursor block."""
    w = h * 0.86
    t = h * 0.2
    gap = t * 0.4
    x0, y0 = cx - w / 2, cy - h / 2
    draw.rectangle((x0, y0, x0 + t, y0 + h), fill=paper)
    draw.rectangle((x0, y0, x0 + w, y0 + t), fill=paper)
    draw.rectangle((x0, y0 + h - t, x0 + w, y0 + h), fill=paper)
    my = cy - t / 2
    block = x0 + w - t * 0.5
    draw.rectangle((x0 + t + gap, my, block - gap, my + t), fill=accent)
    draw.rectangle((block, my, x0 + w, my + t), fill=accent)


def body(img, box, full):
    """The ink chassis: a matte top-lit face, a drafting grid, crop marks and a hairline edge."""
    x0, y0, x1, y1 = box
    face = Image.new("RGB", img.size, INK)
    fd = ImageDraw.Draw(face)
    for i in range(int(y0), int(y1)):
        k = (i - y0) / (y1 - y0)
        c = tuple(round(INK_TOP[j] + (INK[j] - INK_TOP[j]) * min(1, k * 1.4)) for j in range(3))
        fd.line((x0, i, x1, i), fill=c)
    grid = Image.new("RGBA", img.size, (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    cells = 12
    step = (x1 - x0) / cells
    for k in range(1, cells):
        gd.line((x0 + k * step, y0, x0 + k * step, y1), fill=(*PAPER, 9), width=SS)
        gd.line((x0, y0 + k * step, x1, y0 + k * step), fill=(*PAPER, 9), width=SS)
    arm, inset, wt = step * 0.55, step * 1.0, 3 * SS
    for sx, sy in ((x0, y0), (x1, y0), (x0, y1), (x1, y1)):
        dx = 1 if sx == x0 else -1
        dy = 1 if sy == y0 else -1
        px, py = sx + dx * inset, sy + dy * inset
        gd.line((px, py, px + dx * arm, py), fill=(*HATCH, 120), width=wt)
        gd.line((px, py, px, py + dy * arm), fill=(*HATCH, 120), width=wt)
    face = Image.alpha_composite(face.convert("RGBA"), grid)
    mask = Image.new("L", img.size, 0)
    md = ImageDraw.Draw(mask)
    if full:
        md.rectangle(box, fill=255)
    else:
        md.polygon(squircle(box), fill=255)
    if not full:
        shadow = mask.filter(ImageFilter.GaussianBlur(14 * SS)).point(lambda v: v * 0.45)
        shade = Image.new("RGBA", img.size, (0, 0, 0, 255))
        shade.putalpha(shadow)
        img.alpha_composite(shade, (0, 10 * SS))
    img.paste(face, (0, 0), mask)
    if not full:
        rim = ImageDraw.Draw(img)
        rim.line(squircle(box) + [squircle(box)[0]], fill=(*PAPER, 14), width=2 * SS)


def save(img, name, mode):
    out = img.resize((1024, 1024), Image.LANCZOS).convert(mode)
    out.save(ASSETS / name, optimize=True)
    print(f"wrote {ASSETS / name} ({mode})")


def desktop():
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    pad = 100 * SS
    body(img, (pad, pad, S - pad, S - pad), full=False)
    mark(ImageDraw.Draw(img), S / 2, S / 2, (S - 2 * pad) * 0.44, PAPER, ACCENT)
    save(img, "icon.png", "RGBA")


def ios():
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    body(img, (0, 0, S, S), full=True)
    mark(ImageDraw.Draw(img), S / 2, S / 2, S * 0.44, PAPER, ACCENT)
    save(img, "icon-ios.png", "RGB")


def android():
    fg = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    mark(ImageDraw.Draw(fg), S / 2, S / 2, S * 0.3, PAPER, ACCENT)
    save(fg, "icon-android.png", "RGBA")
    mono = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    mark(ImageDraw.Draw(mono), S / 2, S / 2, S * 0.3, (255, 255, 255), (255, 255, 255))
    save(mono, "icon-android-mono.png", "RGBA")


if __name__ == "__main__":
    if len(sys.argv) > 1:
        sys.exit("usage: python gen-icon.py")
    desktop()
    ios()
    android()
