"""Обложка под Instagram + TikTok: лицо ярче, текст в зоне, свободной от интерфейса TikTok
(низ ~y>1500 и правый край заняты кнопками). Текст не выдумывать - только из ролика или нейтральный."""
import argparse, subprocess, os, tempfile
from PIL import Image, ImageDraw, ImageFont, ImageEnhance, ImageFilter
ap = argparse.ArgumentParser()
ap.add_argument("video"); ap.add_argument("dst"); ap.add_argument("--t", type=float, default=110)
ap.add_argument("--tag", default="ВАЖНО"); ap.add_argument("--h1", default="ДОСМОТРИ")
ap.add_argument("--h2", default="ДО КОНЦА"); ap.add_argument("--scale", type=float, default=1.15)
ap.add_argument("--dy", type=int, default=0)
a = ap.parse_args()
W, H = 1080, 1920; PINK = (255, 31, 109)
tmp = tempfile.mktemp(suffix=".png")
subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(a.t), "-i", a.video, "-frames:v", "1", tmp], check=True)
im = Image.open(tmp).convert("RGB"); os.remove(tmp)
s = max(W / im.width, H / im.height) * a.scale
im = im.resize((int(im.width * s), int(im.height * s)), Image.LANCZOS)
x0 = (im.width - W) // 2; y0 = max(0, min(im.height - H, (im.height - H) // 2 - a.dy))
im = im.crop((x0, y0, x0 + W, y0 + H))
im = ImageEnhance.Brightness(im).enhance(1.55); im = ImageEnhance.Contrast(im).enhance(1.12)
im = ImageEnhance.Color(im).enhance(1.12)
# розовое свечение справа-сверху и тёмный градиент снизу под текст
glow = Image.new("RGBA", (W, H), (0, 0, 0, 0)); g = ImageDraw.Draw(glow)
g.ellipse([450, -250, 1350, 650], fill=PINK + (120,)); glow = glow.filter(ImageFilter.GaussianBlur(160))
im = Image.alpha_composite(im.convert("RGBA"), glow)
grad = Image.new("RGBA", (W, H), (0, 0, 0, 0)); gd = ImageDraw.Draw(grad)
for y in range(1000, H):
    gd.line([(0, y), (W, y)], fill=(8, 6, 20, int(235 * min(1, (y - 1000) / 380))))
im = Image.alpha_composite(im, grad).convert("RGB"); d = ImageDraw.Draw(im)
FP = "/usr/share/fonts/opentype/inter/Inter-ExtraBold.otf"
def font(n): return ImageFont.truetype(FP, n)
def fit(t, mw, mx):
    n = mx
    while font(n).getlength(t) > mw: n -= 2
    return font(n)
cx = 450  # центр сдвинут влево от кнопок TikTok справа
# плашка-тег
ft = fit(a.tag, 600, 74); w = ft.getlength(a.tag)
d.rounded_rectangle([cx - w / 2 - 44, 1180, cx + w / 2 + 44, 1180 + ft.size + 40], radius=34, fill=PINK)
d.text((cx - w / 2, 1180 + 14), a.tag, font=ft, fill=(255, 255, 255))
# заголовок
lines = [a.h1, a.h2]; fs = min(fit(l, 840, 220).size for l in lines); f = font(fs)
for i, l in enumerate(lines):
    y = 1180 + ft.size + 80 + i * int(fs * 1.02); w = f.getlength(l)
    d.text((cx - w / 2 + 6, y + 8), l, font=f, fill=(0, 0, 0))
    d.text((cx - w / 2, y), l, font=f, fill=(255, 255, 255) if i == 0 else (255, 214, 0))
im.save(a.dst); im.save(a.dst.rsplit(".", 1)[0] + ".jpg", quality=94); print("ok", a.dst)
