#!/usr/bin/env python3
"""Генерация PNG-иконок для PWA «Сонный диктофон» с суперсэмплингом."""

import math
import os
from PIL import Image, ImageDraw, ImageFilter

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "icons")
os.makedirs(OUT_DIR, exist_ok=True)


def render_icon(size: int) -> Image.Image:
    scale = 4
    w = size * scale
    h = size * scale

    # Глубокий ночной градиент (тёмный индиго к почти чёрному).
    bg = Image.new("RGBA", (w, h), (11, 13, 20, 255))
    bg_draw = ImageDraw.Draw(bg)
    cx, cy = w * 0.5, h * 0.44
    max_r = w * 0.78
    steps = 48
    for i in range(steps, 0, -1):
        t = i / steps
        r = max_r * t
        # От #1b2238 в центре к #090b12 по краям.
        cr = int(9 + (27 - 9) * (1 - t) ** 1.5)
        cg = int(11 + (34 - 11) * (1 - t) ** 1.5)
        cb = int(18 + (56 - 18) * (1 - t) ** 1.5)
        bg_draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(cr, cg, cb, 255))

    # Мягкое тёплое сияние вокруг луны.
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    g_draw = ImageDraw.Draw(glow)
    gr = w * 0.30
    g_draw.ellipse((w * 0.48 - gr, h * 0.48 - gr, w * 0.48 + gr, h * 0.48 + gr), fill=(235, 190, 120, 48))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=w * 0.08))
    bg = Image.alpha_composite(bg, glow)

    # Полумесяц (разность двух кругов на отдельной маске).
    moon_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    mask = Image.new("L", (w, h), 0)
    m_draw = ImageDraw.Draw(mask)
    mr = w * 0.27
    mx, my = w * 0.49, h * 0.50
    m_draw.ellipse((mx - mr, my - mr, mx + mr, my + mr), fill=255)
    cut_r = mr * 0.86
    cut_x = mx + mr * 0.44
    cut_y = my - mr * 0.16
    m_draw.ellipse((cut_x - cut_r, cut_y - cut_r, cut_x + cut_r, cut_y + cut_r), fill=0)

    # Тёплый лунный цвет.
    moon_fill = Image.new("RGBA", (w, h), (244, 207, 146, 255))
    moon_layer.paste(moon_fill, (0, 0), mask)
    bg = Image.alpha_composite(bg, moon_layer)

    # Несколько аккуратных звёздочек и мягких звуковых дуг.
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)

    def draw_star(sx, sy, sr, color):
        pts = []
        for k in range(8):
            ang = k * math.pi / 4
            rad = sr if k % 2 == 0 else sr * 0.34
            pts.append((sx + math.cos(ang) * rad, sy + math.sin(ang) * rad))
        od.polygon(pts, fill=color)

    draw_star(w * 0.72, h * 0.28, w * 0.055, (248, 224, 178, 235))
    draw_star(w * 0.26, h * 0.26, w * 0.032, (215, 222, 245, 175))
    od.ellipse(
        (w * 0.76 - w * 0.015, h * 0.44 - w * 0.015, w * 0.76 + w * 0.015, h * 0.44 + w * 0.015),
        fill=(244, 207, 146, 175),
    )
    od.ellipse(
        (w * 0.23 - w * 0.013, h * 0.67 - w * 0.013, w * 0.23 + w * 0.013, h * 0.67 + w * 0.013),
        fill=(210, 218, 240, 150),
    )

    # Три маленькие звуковые полоски справа внутри изгиба луны (намёк на диктофон).
    bar_x = w * 0.57
    bar_y = h * 0.51
    bar_w = max(4, int(w * 0.025))
    bar_gap = w * 0.050
    bar_heights = [w * 0.055, w * 0.115, w * 0.072]
    for idx, bh in enumerate(bar_heights):
        x0 = bar_x + idx * bar_gap
        y0 = bar_y - bh / 2
        od.rounded_rectangle(
            (x0, y0, x0 + bar_w, y0 + bh),
            radius=bar_w / 2,
            fill=(244, 207, 146, 215),
        )

    bg = Image.alpha_composite(bg, overlay)
    return bg.convert("RGB").resize((size, size), Image.Resampling.LANCZOS)


def main():
    targets = [
        ("icon-192.png", 192),
        ("icon-512.png", 512),
        ("apple-touch-icon.png", 180),
    ]
    for name, sz in targets:
        path = os.path.join(OUT_DIR, name)
        render_icon(sz).save(path, format="PNG", optimize=True)
        print(f"wrote {path} ({sz}x{sz})")


if __name__ == "__main__":
    main()
