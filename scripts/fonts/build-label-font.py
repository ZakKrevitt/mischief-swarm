"""
Rebuilds scripts/fonts/label-font.json, the glyph atlas the contact sheet draws its labels
with, so labels never depend on ffmpeg's drawtext (many ffmpeg builds, Homebrew's included,
ship without it).

    python3 scripts/fonts/build-label-font.py path/to/BricolageGrotesque[opsz,wdth,wght].ttf

The font is Bricolage Grotesque (SIL Open Font License, see OFL.txt), the page's typeface,
at semibold, 13 px. Only printable ASCII is included; other characters draw as a space.
"""
import base64, json, sys, zlib
from PIL import Image, ImageDraw, ImageFont

SIZE = 13
font = ImageFont.truetype(sys.argv[1], SIZE)
font.set_variation_by_axes([12, 600, 100])  # optical size, weight, width
ascent, descent = font.getmetrics()
height = ascent + descent

chars = [chr(c) for c in range(32, 127)]
glyphs, x = {}, 0
widths = []
for ch in chars:
    adv = font.getlength(ch)
    l, t, r, b = font.getbbox(ch)
    left = min(0, l)
    w = max(int(round(adv)), r) - left
    glyphs[ch] = {"x": x, "w": w, "left": left, "advance": round(adv, 3)}
    widths.append(w)
    x += w + 1
atlas = Image.new("L", (x, height), 0)
draw = ImageDraw.Draw(atlas)
for ch, g in glyphs.items():
    draw.text((g["x"] - g["left"], 0), ch, font=font, fill=255)

out = {
    "font": "Bricolage Grotesque SemiBold 13px (SIL OFL 1.1)",
    "height": height,
    "atlasWidth": x,
    "glyphs": glyphs,
    "alpha": base64.b64encode(zlib.compress(atlas.tobytes(), 9)).decode(),
}
path = __file__.replace("build-label-font.py", "label-font.json")
with open(path, "w") as f:
    json.dump(out, f, separators=(",", ":"))
print(f"wrote {path}: {len(chars)} glyphs, {x}x{height} atlas")
