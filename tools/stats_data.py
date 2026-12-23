"""Data for the home page hanja tip (a hanja in one of your learning words that is also in words you know). Writes
<repo>/data/tip.json.gz (renamed from stats.json.gz when the hanja came back: data files are cached by name and
build date, so a changed file needs a new name unless the whole dictionary is rebuilt):

  {"lv": {"초": [keys], "중": [keys], "고": [keys]},   # keys of words at each level (best level of the page)
   "hj": {key: "音음樂악"}}                             # the word's hanja, each followed by its reading in this word
                                                         # (the key's syllable; "·" when the spelling doesn't line up)

Only 기초사전 (the learner dictionary) is used, so the numbers count words a learner meets. Run after parse.py:
    ~/projects/ai-tool-venv/bin/python3 tools/stats_data.py
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
import build  # noqa: E402  (to_key, HAN, LEVEL_SCORE, write_json)

IN = os.path.join(build.DEFAULT_IN, "krdict.jsonl")
OUT = os.path.join(build.DEFAULT_OUT, "tip.json.gz")


def main():
    best = {}  # key -> best level (초급 > 중급 > 고급)
    hanja = {}  # key -> {char: reading}
    with open(IN, encoding="utf-8") as f:
        for line in f:
            e = json.loads(line)
            key = build.to_key(e["w"])
            level = e.get("level")
            if level in build.LEVEL_SCORE and build.LEVEL_SCORE[level] > build.LEVEL_SCORE.get(best.get(key), 0):
                best[key] = level
            for spelling in (e.get("origin") or "").split("/"):
                chars = build.HAN.findall(spelling)
                if not chars:
                    continue
                aligned = len(spelling) == len(key) and all(build.HAN.match(c) for c in spelling)
                got = hanja.setdefault(key, {})
                for i, ch in enumerate(spelling if aligned else chars):
                    if build.HAN.match(ch) and ch not in got:
                        got[ch] = key[i] if aligned else "·"
    lv = {"초": [], "중": [], "고": []}
    for key, level in sorted(best.items()):
        lv[level[0]].append(key)
    hj = {k: "".join(c + r for c, r in v.items()) for k, v in sorted(hanja.items()) if v}
    build.write_json(OUT, {"lv": lv, "hj": hj})
    print({k: len(v) for k, v in lv.items()}, "words with hanja:", len(hj), "->", OUT, os.path.getsize(OUT) // 1024, "KB")


if __name__ == "__main__":
    main()
