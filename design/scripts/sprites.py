# Cut the generated character sheets into one sprite strip per character for the Tender House stage.
# design/sheets/<name>.webp is a row of four standing poses (idle, hold, cheer, stop), facing left in three-quarter view;
# design/sheets/<name>-walk.webp is a row of four side-on walk frames facing right (contact, passing, contact, passing).
#   python3 design/scripts/sprites.py
# Output: web/cast/<name>.webp, 8 frames in a row: idle, hold, cheer, stop, walk1..walk4, each CELL px, feet on the bottom.
import os
import numpy as np
from PIL import Image
from scipy import ndimage

RAW, OUT = 'design/sheets', 'web/cast'
NAMES = ['ada', 'nora', 'karl', 'priya', 'cole', 'quill']
CELL = (170, 260)
HEIGHT = {'quill': 196}   # everyone else stands 236 px tall in the strip
os.makedirs(OUT, exist_ok=True)


def key(path, tol=16):
    """Foreground mask: everything not connected to the edge through near-background-grey pixels."""
    a = np.asarray(Image.open(path).convert('RGB')).astype(int)
    border = np.concatenate([a[:6].reshape(-1, 3), a[-6:].reshape(-1, 3), a[:, :6].reshape(-1, 3), a[:, -6:].reshape(-1, 3)])
    bg = np.median(border, axis=0)
    near = np.abs(a - bg).max(axis=2) <= tol
    lab, _ = ndimage.label(near)
    edge = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))
    bgm = np.isin(lab, edge[edge > 0])
    # enclosed pockets of exact background (between an arm and the body)
    lab2, n2 = ndimage.label((np.abs(a - bg).max(axis=2) <= 5) & ~bgm)
    if n2:
        sizes = ndimage.sum(np.ones(lab2.shape), lab2, range(1, n2 + 1))
        bgm |= np.isin(lab2, 1 + np.flatnonzero(sizes > 500))
    fg = ndimage.binary_opening(~bgm, iterations=1)
    lab3, n3 = ndimage.label(fg)
    if n3:
        sizes = ndimage.sum(fg, lab3, range(1, n3 + 1))
        fg = np.isin(lab3, 1 + np.flatnonzero(sizes > 150))
    rgba = np.dstack([a.astype(np.uint8), (fg * 255).astype(np.uint8)])
    # soften the edge by one pixel
    alpha = ndimage.uniform_filter(fg.astype(float), 3)
    rgba[..., 3] = (np.minimum(alpha * 1.6, 1) * fg.max() * 255).astype(np.uint8) * (ndimage.binary_dilation(fg))
    return Image.fromarray(rgba, 'RGBA'), fg


def split(fg, parts=4):
    """Column ranges of each pose: cut where the column profile is emptiest near each quarter."""
    prof = fg.sum(axis=0)
    n = len(prof)
    cuts = [0]
    for k in range(1, parts):
        lo, hi = int(n * (k / parts - 0.09)), int(n * (k / parts + 0.09))
        cuts.append(lo + int(np.argmin(prof[lo:hi])))
    cuts.append(n)
    return [(cuts[i], cuts[i + 1]) for i in range(parts)]


def frames(path):
    im, fg = key(path)
    out = []
    for x0, x1 in split(fg):
        sub = fg[:, x0:x1]
        ys, xs = np.nonzero(sub)
        out.append(im.crop((x0 + xs.min(), ys.min(), x0 + xs.max() + 1, ys.max() + 1)))
    return out


for name in NAMES:
    poses = frames(f'{RAW}/{name}.webp')
    walks = frames(f'{RAW}/{name}-walk.webp')
    target = HEIGHT.get(name, 236)
    scale_pose = target / poses[0].height
    scale_walk = target * 0.985 / max(w.height for w in walks)
    strip = Image.new('RGBA', (CELL[0] * 8, CELL[1]), (0, 0, 0, 0))
    for i, f in enumerate(poses + walks):
        s = scale_pose if i < 4 else scale_walk
        f = f.resize((max(1, round(f.width * s)), max(1, round(f.height * s))), Image.LANCZOS)
        if f.width > CELL[0]:   # wide poses (arms out) shrink to fit the cell
            r = CELL[0] / f.width
            f = f.resize((CELL[0], round(f.height * r)), Image.LANCZOS)
        strip.alpha_composite(f, (i * CELL[0] + (CELL[0] - f.width) // 2, CELL[1] - 2 - f.height))
    strip.save(f'{OUT}/{name}.webp', quality=88)
    # a head-and-shoulders avatar for the feed, from the idle pose
    idle = poses[0]
    w = idle.width
    head = idle.crop((0, 0, w, int(w * 1.0))).resize((96, 96), Image.LANCZOS)
    head.save(f'{OUT}/{name}-head.webp', quality=90)
    print(name, 'poses', [p.size for p in poses], 'walks', [p.size for p in walks])
