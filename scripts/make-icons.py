# -*- coding: utf-8 -*-
"""
把一张方形插画做成全套应用图标。

源图四角是纯白（圆角外的底色），这里先把连通的白抠成透明，再统一套一层圆角蒙版，
避免缩到 32px 时边上挂一圈白毛刺。

产出：
  根目录         qqagent-icon.png / qqagent-icon.ico（Electron 窗口、托盘、exe）
  web/companion  favicon.png、apple-touch-icon.png
  web/mobile     icon-192/512.png、icon-maskable-512.png、apple-touch-icon.png

用法：python scripts/make-icons.py [源图]
"""
import sys, os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "refs", "companion-icon-src.jpg")
SRC = os.path.abspath(SRC)
BASE = 1024
RADIUS = int(BASE * 0.185)   # 与源图圆角基本一致，内缩 1~2px 清掉白边

im = Image.open(SRC).convert("RGBA")
if im.size != (BASE, BASE):
    im = im.resize((BASE, BASE), Image.LANCZOS)

# 1) 四角连通白 -> 透明（thresh 小一点，别啃进画面里的米白围巾）
for corner in [(0, 0), (BASE - 1, 0), (0, BASE - 1), (BASE - 1, BASE - 1)]:
    ImageDraw.floodfill(im, corner, (0, 0, 0, 0), thresh=18)

# 2) 圆角蒙版，顺带抹掉抗锯齿留下的白边
mask = Image.new("L", (BASE, BASE), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, BASE - 1, BASE - 1], radius=RADIUS, fill=255)
im.putalpha(Image.composite(im.getchannel("A"), Image.new("L", (BASE, BASE), 0), mask))

# 3) 取样天空色当不透明背景（iOS/maskable 需要）
bg = im.getpixel((BASE // 2, 12))[:3]

def out(img, rel):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    img.save(p)
    print(f"  {rel}  {img.size[0]}x{img.size[1]}")

def solid(size, scale=1.0):
    """底色 + 居中缩放，给 maskable / apple-touch-icon 这种不能透明的场景"""
    canvas = Image.new("RGB", (size, size), bg)
    w = int(size * scale)
    art = im.resize((w, w), Image.LANCZOS)
    canvas.paste(art, ((size - w) // 2, (size - w) // 2), art)
    return canvas

print("生成图标：")
out(im.resize((1024, 1024), Image.LANCZOS), "web/mobile/icon-1024.png")
out(im.resize((512, 512), Image.LANCZOS), "web/mobile/icon-512.png")
out(im.resize((192, 192), Image.LANCZOS), "web/mobile/icon-192.png")
out(solid(512, 0.88), "web/mobile/icon-maskable-512.png")
out(solid(180, 1.0), "web/mobile/apple-touch-icon.png")
out(im.resize((64, 64), Image.LANCZOS), "web/mobile/favicon.png")
out(im.resize((512, 512), Image.LANCZOS), "qqagent-icon.png")
out(im.resize((256, 256), Image.LANCZOS), "web/companion/favicon.png")
out(solid(180, 1.0), "web/companion/apple-touch-icon.png")

# ICO：从 256 图逐级缩，PIL 会为每个 size 存一份
im.resize((256, 256), Image.LANCZOS).save(
    os.path.join(ROOT, "qqagent-icon.ico"),
    format="ICO",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)
print("  qqagent-icon.ico  多尺寸")
print(f"背景色 {'#%02x%02x%02x' % bg}")

# ---------- Android 启动图标 ----------
# 有 android/ 工程才生成。方形图标铺不透明底色（系统自己会裁形状），
# round 版本另做圆形蒙版，避免桌面上出现方中带圆。
ANDROID = os.path.join(ROOT, "android", "app", "src", "main", "res")
if os.path.isdir(ANDROID):
    print("Android 图标：")
    for folder, size in [
        ("mipmap-mdpi", 48),
        ("mipmap-hdpi", 72),
        ("mipmap-xhdpi", 96),
        ("mipmap-xxhdpi", 144),
        ("mipmap-xxxhdpi", 192),
    ]:
        d = os.path.join(ANDROID, folder)
        os.makedirs(d, exist_ok=True)
        square = solid(size, 1.0)
        square.save(os.path.join(d, "ic_launcher.png"))
        # 圆形
        circle = solid(size, 0.92).convert("RGBA")
        cmask = Image.new("L", (size, size), 0)
        ImageDraw.Draw(cmask).ellipse([0, 0, size - 1, size - 1], fill=255)
        circle.putalpha(cmask)
        circle.save(os.path.join(d, "ic_launcher_round.png"))
        print(f"  {folder}  {size}px")

    # 自适应图标（Android 8+）：前景缩到 76%，背景铺取样底色。
    # 安全区是中间 66%，但我们的素材本身是满幅插画，用 76% 才能填满圆形/方形蒙版，
    # 代价只是四边各被裁掉一点点。
    anydpi = os.path.join(ANDROID, "mipmap-anydpi-v26")
    os.makedirs(anydpi, exist_ok=True)
    fg_dir = os.path.join(ANDROID, "drawable-v24")
    os.makedirs(fg_dir, exist_ok=True)
    # 前景放一张 432 的透明图，系统按密度缩放
    fg = Image.new("RGBA", (432, 432), (0, 0, 0, 0))
    art = im.resize((int(432 * 0.76), int(432 * 0.76)), Image.LANCZOS)
    fg.paste(art, ((432 - art.size[0]) // 2, (432 - art.size[1]) // 2), art)
    fg.save(os.path.join(ANDROID, "drawable-v24", "ic_launcher_foreground.png"))
    Image.new("RGB", (432, 432), bg).save(os.path.join(ANDROID, "drawable-v24", "ic_launcher_background.png"))

    for name in ("ic_launcher.xml", "ic_launcher_round.xml"):
        with open(os.path.join(anydpi, name), "w", encoding="utf-8") as f:
            f.write(
                '<?xml version="1.0" encoding="utf-8"?>\n'
                '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
                '    <background android:drawable="@drawable/ic_launcher_background"/>\n'
                '    <foreground android:drawable="@drawable/ic_launcher_foreground"/>\n'
                '</adaptive-icon>\n'
            )
    print("  自适应图标（anydpi-v26）")
