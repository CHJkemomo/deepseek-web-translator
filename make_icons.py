# 生成 DeepSeek 网页翻译插件图标（16/48/128 px，蓝紫渐变 + 白色"译"字）
import os
from PIL import Image, ImageDraw, ImageFont

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'icons')
os.makedirs(OUT, exist_ok=True)

def make_base(size):
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    top = (31, 111, 235)      # #1f6feb
    bottom = (83, 56, 214)    # #5338d6
    for y in range(size):
        t = y / max(size - 1, 1)
        c = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)) + (255,)
        d.line([(0, y), (size, y)], fill=c)
    mask = Image.new('L', (size, size), 0)
    dm = ImageDraw.Draw(mask)
    dm.rounded_rectangle([0, 0, size - 1, size - 1], radius=int(size * 0.24), fill=255)
    img.putalpha(mask)
    return img

def load_font(size):
    for fp in [r'C:\Windows\Fonts\msyh.ttc', r'C:\Windows\Fonts\msyhbd.ttc',
               r'C:\Windows\Fonts\simhei.ttf', r'C:\Windows\Fonts\Deng.ttf',
               r'C:\Windows\Fonts\arial.ttf']:
        if os.path.exists(fp):
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                pass
    return None

for s in (16, 48, 128):
    img = make_base(s)
    d = ImageDraw.Draw(img)
    f = load_font(int(s * 0.62))
    if f:
        txt = '译'
        bb = d.textbbox((0, 0), txt, font=f)
        w, h = bb[2] - bb[0], bb[3] - bb[1]
        d.text(((s - w) / 2 - bb[0], (s - h) / 2 - bb[1]), txt, font=f, fill=(255, 255, 255, 255))
    img.save(os.path.join(OUT, 'icon%d.png' % s))
    print('icon%d.png ok' % s)
