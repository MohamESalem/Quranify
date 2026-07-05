"""Generate the Quranify extension icons from the app glyph:
a deep-green rounded square holding a white headphones arc, a gold crescent
moon, gold audio-wave bars and a white open book. Rendered at high supersample
then downscaled with LANCZOS for crisp edges at every size."""
from PIL import Image, ImageDraw
import os
import math

OUT = os.path.join(os.path.dirname(__file__), "icons")
os.makedirs(OUT, exist_ok=True)

SS = 8  # supersample factor

GREEN = (0x1d, 0x40, 0x36)   # deep teal-green background  #1d4036
CREAM = (0xf3, 0xee, 0xe3)   # off-white headphones / book  #f3eee3
GOLD = (0xd2, 0xa6, 0x3e)    # crescent + waves             #d2a63e


def rounded_mask(size, radius):
    m = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def make(size):
    S = size * SS
    icon = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # --- background: rounded green square ---
    bg = Image.new("RGBA", (S, S), GREEN + (255,))
    radius = round(S * 0.23)
    icon.paste(bg, (0, 0), rounded_mask(S, radius))

    d = ImageDraw.Draw(icon)

    def u(v):
        """0..1 coordinate -> pixels."""
        return v * S

    # ---------------- headphones ----------------
    # Outer arc band (open at the bottom), drawn as a thick arc.
    cx, cy = u(0.5), u(0.46)
    band_w = u(0.052)
    r_out = u(0.30)
    # arc from ~200deg to ~340deg (top semicircle, open bottom)
    d.arc([cx - r_out, cy - r_out, cx + r_out, cy + r_out],
          start=198, end=342, fill=CREAM + (255,), width=round(band_w))

    # ear cups (rounded vertical capsules) at the arc ends
    cup_w = u(0.085)
    cup_h = u(0.16)
    cup_r = cup_w / 2
    cup_cy = u(0.55)
    for sx in (-1, 1):
        ccx = cx + sx * (r_out + band_w * 0.15)
        d.rounded_rectangle(
            [ccx - cup_w / 2, cup_cy - cup_h / 2,
             ccx + cup_w / 2, cup_cy + cup_h / 2],
            radius=cup_r, fill=CREAM + (255,))

    # ---------------- crescent moon (gold) ----------------
    mcx, mcy = u(0.5), u(0.34)
    mr = u(0.072)
    moon = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    md = ImageDraw.Draw(moon)
    md.ellipse([mcx - mr, mcy - mr, mcx + mr, mcy + mr], fill=GOLD + (255,))
    # cut a shifted circle to carve the crescent
    off = mr * 0.62
    md.ellipse([mcx - mr + off, mcy - mr - off * 0.15,
                mcx + mr + off, mcy + mr - off * 0.15], fill=(0, 0, 0, 0))
    icon.alpha_composite(moon)

    # ---------------- audio-wave bars (gold) ----------------
    bar_w = u(0.022)
    gap = u(0.018)
    n = 5
    heights = [0.06, 0.10, 0.14, 0.10, 0.06]  # symmetric, tall centre
    total_w = n * bar_w + (n - 1) * gap
    start_x = u(0.5) - total_w / 2
    mid_y = u(0.535)
    for i, h in enumerate(heights):
        bx = start_x + i * (bar_w + gap)
        bh = u(h)
        d.rounded_rectangle(
            [bx, mid_y - bh, bx + bar_w, mid_y + bh],
            radius=bar_w / 2, fill=GOLD + (255,))

    # ---------------- open book (white) ----------------
    # two pages meeting at a low centre spine, fanning up-outwards
    spine_top = (u(0.5), u(0.62))
    spine_bot = (u(0.5), u(0.76))
    L_outer_top = (u(0.30), u(0.60))
    L_outer_bot = (u(0.34), u(0.70))
    R_outer_top = (u(0.70), u(0.60))
    R_outer_bot = (u(0.66), u(0.70))

    left = [spine_top, L_outer_top, L_outer_bot, spine_bot]
    right = [spine_top, R_outer_top, R_outer_bot, spine_bot]
    d.polygon(left, fill=CREAM + (255,))
    d.polygon(right, fill=CREAM + (255,))
    # subtle spine valley
    d.line([spine_top, spine_bot], fill=GREEN + (255,),
           width=max(1, round(S * 0.006)))

    return icon.resize((size, size), Image.LANCZOS)


for s in (16, 32, 48, 128):
    img = make(s)
    img.save(os.path.join(OUT, f"icon{s}.png"))
    print("wrote", f"icon{s}.png")
