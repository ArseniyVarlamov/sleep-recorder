#!/usr/bin/env python3
"""Генерация минималистичных PNG-иконок для PWA."""

import os
from PIL import Image, ImageDraw

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "icons")
os.makedirs(OUT_DIR, exist_ok=True)


def render_icon(size: int) -> Image.Image:
    scale = 4
    w = size * scale
    h = size * scale

    bg = Image.new("RGBA", (w, h), (14, 14, 17, 255))

    # Чёткий белый полумесяц без градиентов и свечений.
    moon_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    mask = Image.new("L", (w, h), 0)
    m_draw = ImageDraw.Draw(mask)
    mr = w * 0.28
    mx, my = w * 0.48, h * 0.50
    m_draw.ellipse((mx - mr, my - mr, mx + mr, my + mr), fill=255)
    cut_r = mr * 0.85
    cut_x = mx + mr * 0.45
    cut_y = my - mr * 0.16
    m_draw.ellipse((cut_x - cut_r, cut_y - cut_r, cut_x + cut_r, cut_y + cut_r), fill=0)

    moon_fill = Image.new("RGBA", (w, h), (245, 245, 247, 255))
    moon_layer.paste(moon_fill, (0, 0), mask)
    bg = Image.alpha_composite(bg, moon_layer)

    # Одна чистая красная точка записи справа.
    od = ImageDraw.Draw(bg)
    dr = w * 0.055
    dx, dy = w * 0.67, h * 0.48
    od.ellipse((dx - dr, dy - dr, dx + dr, dy + dr), fill=(255, 69, 58, 255))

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
