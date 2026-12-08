"""ASS-субтитры в стиле топ-блогеров: КАПС, 2-3 слова на карточке, текущее слово жёлтое,
лёгкий «поп» при появлении слова. words.json: [[слово,start,end],...] (время исходника);
cuts.json - вырезанные интервалы (для пересчёта времени).
Использование: make_subs.py words.json out.ass [--cuts cuts.json] [--y 1240] [--size 104]"""
import argparse, json, re
ap = argparse.ArgumentParser()
ap.add_argument("words"); ap.add_argument("dst"); ap.add_argument("--cuts"); ap.add_argument("--y", type=int, default=1240)
ap.add_argument("--size", type=int, default=96); ap.add_argument("--hl", default="00D6FF", help="цвет текущего слова BGR, FFFFFF = белый"); ap.add_argument("--outline", type=int, default=9); ap.add_argument("--shadow", type=int, default=4); ap.add_argument("--per", type=int, default=3)
a = ap.parse_args()
W = json.load(open(a.words)); cuts = json.load(open(a.cuts)) if a.cuts else []
def mp(t):
    d = 0
    for s, e in cuts:
        if t >= e: d += e - s
        elif t > s: d += t - s
    return t - d
def inside_cut(t): return any(s <= t <= e for s, e in cuts)
# правки типичных ошибок распознавания
words = []
for w, s, e in W:
    w = w.strip()
    if w == "то" and words is not None: w = "то"
    words.append([w, s])
out = []; i = 0
while i < len(words):
    if words[i][0] == "то" and i + 1 < len(words) and words[i + 1][0] == "что": i += 1; continue
    if words[i][0] == "чего" and i + 1 < len(words) and words[i + 1][0] == "то":
        out.append(["чего-то", words[i][1]]); i += 2; continue
    w = words[i][0]
    if w == "знакомы": w = "знакомо?"
    out.append([w, words[i][1]]); i += 1
words = [[w.upper(), mp(s)] for w, s in out if not inside_cut(s) or True]
cards = []; cur = []
for k, (w, s) in enumerate(words):
    if cur and (len(cur) >= a.per or s - words[k - 1][1] > 0.9 or len(" ".join(x[0] for x in cur) + w) > 13):
        cards.append(cur); cur = []
    cur.append((w, s))
    if w.endswith("?"): cards.append(cur); cur = []
if cur: cards.append(cur)
def ts(t):
    t = max(0, t); h = int(t // 3600); m = int(t % 3600 // 60); s = t % 60
    return f"{h}:{m:02d}:{s:05.2f}"
hdr = f"""[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2

[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: Main,Inter ExtraBold,{a.size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,{a.outline},{a.shadow},5,60,60,60,1

[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
"""
ev = []
for ci, card in enumerate(cards):
    nxt = cards[ci + 1][0][1] if ci + 1 < len(cards) else None
    for k, (w, s) in enumerate(card):
        e = card[k + 1][1] if k + 1 < len(card) else min(s + 0.7, nxt if nxt else s + 0.7)
        if k + 1 == len(card) and nxt and nxt - s < 0.7: e = nxt
        parts = []
        for j, (w2, _) in enumerate(card):
            if j == k: parts.append("{\\c&H"+a.hl+"&\\fscx112\\fscy112}" + w2 + "{\\c&HFFFFFF&\\fscx100\\fscy100}")
            else: parts.append(w2)
        pop = ("{\\an5\\pos(540,%d)\\fscx88\\fscy88\\t(0,90,\\fscx100\\fscy100)}" if k == 0 else "{\\an5\\pos(540,%d)}") % a.y
        ev.append(f"Dialogue: 0,{ts(s)},{ts(e)},Main,,0,0,0,,{pop}{' '.join(parts)}")
open(a.dst, "w").write(hdr + "\n".join(ev) + "\n"); print(len(cards), "карточек,", len(ev), "событий")
