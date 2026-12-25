"""Draws the README's pictures in .github/assets, the hero and the exploded view in each language and theme; needs fontTools."""

from math import cos, radians
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / ".github" / "assets"
FONTS = {weight: TTFont(ROOT / "app" / "ext" / "ely-app" / "assets" / "fonts" / f"IBMPlexSansSC-{name}.otf")
         for name, weight in (("Regular", 400), ("Medium", 500), ("Bold", 700))}
WIDTH = 1200

# Every solid is a (top, left, right) triple; the names are the app theme's roles.
THEMES = {
    "dark": dict(
        bg="#1E1D1C", frame="#3A3936", text="#F2F1EE", soft="#A8A7A1", faint="#7A7872", grid="#262524", accent="#E8622A",
        plate=("#2C2B29", "#232220", "#191817"), scribe="#3E3D39", block=("#55534E", "#403E3A", "#302F2C"),
        core=("#F2F1EE", "#C9C7C0", "#9A9890"), hot=("#EE5A1C", "#B9410F", "#8C300A"), glass=("#1E1D1C", "#161514", "#111010")),
    "light": dict(
        bg="#F2F1EE", frame="#DAD9D4", text="#1D1D1F", soft="#66655F", faint="#A3A19A", grid="#EAE9E5", accent="#CC4A14",
        plate=("#E1E0DB", "#CBC9C3", "#B2B0A8"), scribe="#C6C4BD", block=("#FCFCFA", "#D6D4CE", "#BAB8B0"),
        core=("#2B2A29", "#1D1C1B", "#121111"), hot=("#E0571C", "#B5420F", "#8E330A"), glass=("#3A3936", "#2B2A29", "#1D1C1B")),
}

COPY = {
    "en": dict(
        lines=("Your coding agents.", "They keep running."),
        sub=("Run Claude Code, Codex, and eight more coding CLIs on", "your own machine—control them from desktop or phone."),
        foot=("Desktop · iOS · Android", "10 ACP coding agents", "No Ely account or server"),
        parts=(("Ely app", "Desktop and phone"), ("Ely Core", "A Rust daemon on each machine"), ("Agent CLIs", "Launched over ACP"))),
    "zh": dict(
        lines=("你的编码助手。", "关掉窗口照跑。"),
        sub=("在本机运行 Claude Code、Codex 等十款编码 CLI，", "桌面手机随时操控。"),
        foot=("桌面端 · iOS · Android", "支持 10 款 ACP 编码 agent", "无 Ely 账号，无 Ely 服务器"),
        parts=(("Ely 应用", "桌面与手机"), ("Ely Core", "每台机器上的 Rust 守护进程"), ("Agent CLI", "经 ACP 启动"))),
}


class Scene:
    """Boxes in an isometric projection: x runs down to the right, y down to the left, z up."""

    def __init__(self, left, top, unit):
        self.left, self.top, self.unit, self.boxes = left, top, unit, []

    def at(self, x, y, z=0.0):
        return self.left + (x - y) * cos(radians(30)) * self.unit, self.top + ((x + y) / 2 - z) * self.unit

    def box(self, x, y, z, w, d, h, paint, marks=()):
        self.boxes.append((x, y, z, x + w, y + d, z + h, paint, marks))

    def draw(self):
        """Paints from the back: a box is behind another when it ends before the other begins on some axis."""
        rest, out = list(self.boxes), []
        while rest:
            back = next((a for a in rest if not any(b is not a and behind(b, a) for b in rest)), None)
            if back is None:
                raise ValueError("boxes overlap: no order to paint them in")
            rest.remove(back)
            out.append(self.solid(*back))
        return "".join(out)

    def solid(self, x0, y0, z0, x1, y1, z1, paint, marks):
        top, left, right = paint
        faces = ((left, ((x0, y1, z1), (x1, y1, z1), (x1, y1, z0), (x0, y1, z0))),
                 (right, ((x1, y0, z1), (x1, y1, z1), (x1, y1, z0), (x1, y0, z0))),
                 (top, ((x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1))))
        return "".join(self.face(fill, points) for fill, points in faces) + "".join(marks)

    def face(self, fill, points):
        d = " ".join(f"{px:.1f},{py:.1f}" for px, py in (self.at(*p) for p in points))
        return f'<polygon points="{d}" fill="{fill}" stroke="{fill}" stroke-width=".5" stroke-linejoin="round"/>'

    def line(self, points, stroke, width=1.0):
        d = " ".join(f"{px:.1f},{py:.1f}" for px, py in (self.at(*p) for p in points))
        return f'<polyline points="{d}" fill="none" stroke="{stroke}" stroke-width="{width}"/>'


def behind(a, b):
    """Whether `a` has to be painted before `b`."""
    ends = [a[i + 3] <= b[i] + 1e-6 for i in range(3)]
    starts = [b[i + 3] <= a[i] + 1e-6 for i in range(3)]
    return any(ends) and not any(starts)


def plate(s, t, w, d, z=0.0, thick=0.7, step=1.0):
    """A machined plate: a scribed grid, a ruler along both near edges and the icon's corner marks."""
    ink, marks = t["scribe"], []
    count = lambda size: range(1, int(size / step))
    marks += [s.line(((i * step, 0, z), (i * step, d, z)), ink, .45) for i in count(w)]
    marks += [s.line(((0, i * step, z), (w, i * step, z)), ink, .45) for i in count(d)]
    marks += [s.line(((i * step / 2, d, z), (i * step / 2, d - (.38 if i % 2 == 0 else .2), z)), t["faint"], .8) for i in range(1, int(w * 2 / step))]
    marks += [s.line(((w, i * step / 2, z), (w - (.38 if i % 2 == 0 else .2), i * step / 2, z)), t["faint"], .8) for i in range(1, int(d * 2 / step))]
    e, n = .75, .9
    for cx, cy, dx, dy in ((e, e, 1, 1), (w - e, e, -1, 1), (e, d - e, 1, -1), (w - e, d - e, -1, -1)):
        marks.append(s.line(((cx + dx * n, cy, z), (cx, cy, z), (cx, cy + dy * n, z)), t["soft"], 1.3))
    s.box(0, 0, z - thick, w, d, thick, t["plate"], marks)


def core(s, t, x, y, z, k, h):
    """The icon's E as a solid: a frame open to the right, the long key and the short one."""
    for px, py, w, d in ((0, 0, 1, 4), (1, 0, 3.3, 1), (0, 4, 4.3, 1)):
        s.box(x + px * k, y + py * k, z, w * k, d * k, h, t["core"])
    for px, w in ((1.4, 2.0), (3.8, .5)):
        s.box(x + px * k, y + 2 * k, z, w * k, k, h, t["hot"])


def track(s, t, z, *runs):
    """Traces laid on the plate, each a (x, y, w, d)."""
    for x, y, w, d in runs:
        s.box(x, y, z, w, d, .1, t["hot"])


def agent(s, t, x, y, z, h, live):
    """A module of the agent rack: vents on its near faces and a key that is lit while it runs."""
    vents = [s.line(((x + .22, y + 1.3, z + h - .32 - i * .24), (x + 1.08, y + 1.3, z + h - .32 - i * .24)), t["block"][2], 1.1) for i in range(int((h - .5) / .24))]
    s.box(x, y, z, 1.3, 1.3, h, t["block"], vents)
    s.box(x + .4, y + .4, z + h, .5, .5, .14, t["hot"] if live else t["plate"])


def screen(s, t, x, y, z, w, h):
    """A display that faces the reader, showing a sidebar, a thread and one key."""
    face = y + .3
    row = lambda a, b, up, ink, wide=1.4: s.line(((x + a * w, face, z + up * h), (x + b * w, face, z + up * h)), ink, wide)
    glass = [s.face(t["glass"][0], ((x + .14, face, z + h - .14), (x + w - .14, face, z + h - .14), (x + w - .14, face, z + .14), (x + .14, face, z + .14)))]
    glass += [s.line(((x + .3 * w, face, z + .14), (x + .3 * w, face, z + h - .14)), "#55534E", .8)]
    glass += [row(.09, end, up, "#8A8882") for end, up in ((.24, .82), (.2, .68), (.25, .54), (.18, .4))]
    glass += [row(.37, end, up, "#C9C7C0") for end, up in ((.86, .82), (.78, .7), (.64, .58))]
    glass += [row(.37, .72, .26, "#55534E", 5), row(.8, .88, .26, t["hot"][0], 5)]
    s.box(x, y, z, w, .3, h, t["block"], glass)


def phone(s, t, x, y, z):
    face = y + .22
    glass = [s.face(t["glass"][0], ((x + .1, face, z + 2.3), (x + 1.1, face, z + 2.3), (x + 1.1, face, z + .12), (x + .1, face, z + .12)))]
    glass += [s.line(((x + .26, face, z + up), (x + end, face, z + up)), "#C9C7C0", 1.3) for end, up in ((.9, 1.95), (.74, 1.65), (.84, 1.35))]
    glass += [s.line(((x + .26, face, z + .45), (x + .94, face, z + .45)), t["hot"][0], 4)]
    s.box(x, y, z, 1.2, .22, 2.42, t["block"], glass)


def bench(t):
    """The hero's scene: ten agents behind the Core, the desktop and the phone in front of it."""
    s = Scene(862, 86, 18.4)
    plate(s, t, 19, 14)
    heights, live = (1.7, 2.3, 1.5, 2.0, 2.7, 1.6, 2.2, 1.8, 2.5, 1.5), (1, 4, 8)
    for i, h in enumerate(heights):
        agent(s, t, 1.25 + i * 1.68, 1.2, 0, h, i in live)
    track(s, t, 0, *((1.75 + i * 1.68, 2.5, .3, .9) for i in live), (3.43, 3.4, 11.76, .3), (8.8, 3.7, .3, .9))
    core(s, t, 6.6, 4.6, 0, 1.05, 1.15)
    for i, h in enumerate((1.0, .7, .7)):
        y = 3.9 + i * 1.6
        s.box(1.5, y, 0, 1.9, 1.2, h, t["block"])
        s.box(2.1, y + .25, h, .7, .7, .12, t["hot"] if i == 0 else t["plate"])
        track(s, t, 0, (3.4, y + .45, .9, .3))
    track(s, t, 0, (4.3, 4.35, .3, 3.5), (4.6, 7.05, 2.0, .3))
    track(s, t, 0, (7.1, 9.85, .3, 1.85), (11.12, 7.05, 4.6, .3), (15.42, 7.35, .3, 2.95))
    s.box(2.5, 11.7, 0, 5.2, 1.4, .2, t["block"])
    screen(s, t, 2.5, 11.8, .2, 5.2, 2.75)
    s.box(14.6, 10.3, 0, 1.9, 1.1, .2, t["block"])
    phone(s, t, 14.95, 10.6, .2)
    return s.draw()


def layers(t):
    """The exploded view: the apps over the Core over the agents, and the axes they come apart along."""
    s, w, d = Scene(345, 86, 14.6), 15, 7.4
    lift = (0.0, 9.4, 18.8)
    out = []
    for z in reversed(lift):
        part = Scene(s.left, s.top + z * s.unit, s.unit)
        plate(part, t, w, d, thick=.55)
        if z == 0:
            screen(part, t, 2.4, 2.6, 0, 6.2, 3.3)
            phone(part, t, 10.8, 3.6, 0)
        elif z == lift[1]:
            core(part, t, 5.3, 1.3, 0, .98, 1.1)
        else:
            for i in range(10):
                agent(part, t, 1.9 + i % 5 * 2.5, 1.4 + i // 5 * 3.2, 0, (1.7, 1.3, 2.0, 1.5, 1.8)[i * 2 % 5], i in (2, 6))
        out.append(part.draw())
    axes = []
    for x, y in ((0, d), (w, 0), (w, d)):
        (ax, ay), end = s.at(x, y, -.55), s.top + lift[-1] * s.unit + ((x + y) / 2) * s.unit
        axes.append(f'<line x1="{ax:.1f}" y1="{ay:.1f}" x2="{ax:.1f}" y2="{end:.1f}" stroke="{t["accent"]}" stroke-width="1" stroke-dasharray="7 3 1.5 3"/>')
    leads = [(s.at(w, 1.2)[0], s.at(w, 1.2)[1] + z * s.unit) for z in lift]
    return "".join(axes) + "".join(out), leads


def sheet(t, height):
    """The drawing sheet: a fine grid with the frame's own corner marks."""
    grid = "".join(f'<path d="M{x} 0V{height}" />' for x in range(40, WIDTH, 40)) + "".join(f'<path d="M0 {y}H{WIDTH}" />' for y in range(40, height, 40))
    corners = "".join(f'<path d="M{x + dx * 14} {y}H{x}V{y + dy * 14}" />' for x, y, dx, dy in
                      ((20, 20, 1, 1), (WIDTH - 20, 20, -1, 1), (20, height - 20, 1, -1), (WIDTH - 20, height - 20, -1, -1)))
    return f'<g stroke="{t["grid"]}" fill="none">{grid}</g><g stroke="{t["faint"]}" stroke-width="1.5" fill="none">{corners}</g>'


def label(x, y, text, size, fill, weight=400, tight=0.0):
    """Text as outlines of the app's own font, so it looks the same everywhere; returns the shape and where it ends."""
    font, k = FONTS[weight], size / FONTS[weight]["head"].unitsPerEm
    glyphs, names, pen = font.getGlyphSet(), font.getBestCmap(), SVGPathPen(None, ntos=lambda v: f"{v:.2f}".rstrip("0").rstrip("."))
    for char in text:
        glyph = glyphs[names[ord(char)]]
        glyph.draw(TransformPen(pen, (k, 0, 0, -k, x, y)))
        x += glyph.width * k + tight * size
    return f'<path d="{pen.getCommands()}" fill="{fill}"/>', x


def mark(t, x, y, k):
    """The icon's E, flat."""
    path = "M0 0h4.3v1H1v3h3.3v1H0z"
    return f'<g transform="translate({x} {y}) scale({k})"><path d="{path}" fill="{t["text"]}"/><path d="M1.4 2h2v1h-2zM3.8 2h.5v1h-.5z" fill="{t["accent"]}"/></g>'


def hero(t, c):
    text = [mark(t, 64, 72, 5.6), label(100, 94, "Ely Agent", 21, t["text"], 700)[0]]
    text += [label(62, 176 + i * 60, line, 52, t["text"], 700, -.012)[0] for i, line in enumerate(c["lines"])]
    text += [label(64, 286 + i * 29, line, 19, t["soft"])[0] for i, line in enumerate(c["sub"])]
    text.append(f'<path d="M64 346H670" stroke="{t["frame"]}"/><path d="M64 346h40" stroke="{t["accent"]}" stroke-width="3"/>')
    x = 64
    for i, phrase in enumerate(c["foot"]):
        if i:
            shape, x = label(x + 14, 379, "/", 15.5, t["faint"], 500)
            text.append(shape)
            x += 14
        shape, x = label(x, 379, phrase, 15.5, t["accent"] if i == 1 else t["soft"], 500)
        text.append(shape)
    return sheet(t, 440) + bench(t) + "".join(text), 440


def exploded(t, c):
    art, leads = layers(t)
    text = []
    for (x, y), (name, does) in zip(leads, c["parts"]):
        text.append(f'<path d="M{x + 8:.1f} {y:.1f}H740" stroke="{t["faint"]}"/><rect x="{x + 4:.1f}" y="{y - 3:.1f}" width="6" height="6" fill="{t["accent"]}"/>')
        text += [label(764, y - 1, name, 26, t["text"], 700)[0], label(764, y + 28, does, 18, t["soft"])[0]]
    return sheet(t, 560) + art + "".join(text), 560


def save(name, picture, height, t):
    target = OUT / f"{name}.svg"
    target.write_text(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {WIDTH} {height}" width="{WIDTH}" height="{height}">'
                      f'<clipPath id="c"><rect width="{WIDTH}" height="{height}" rx="6"/></clipPath>'
                      f'<g clip-path="url(#c)"><rect width="{WIDTH}" height="{height}" fill="{t["bg"]}"/>{picture}</g>'
                      f'<rect x=".5" y=".5" width="{WIDTH - 1}" height="{height - 1}" rx="6" fill="none" stroke="{t["frame"]}"/></svg>\n',
                      encoding="utf-8", newline="\n")
    print(target.relative_to(ROOT).as_posix(), f"{target.stat().st_size // 1024} KB")


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for lang, copy in COPY.items():
        for theme, tones in THEMES.items():
            for name, draw in (("hero", hero), ("layers", exploded)):
                picture, tall = draw(tones, copy)
                save(f"{name}-{lang}-{theme}", picture, tall, tones)
