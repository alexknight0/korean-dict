"""Data for the home page statistics: which 기초사전 words are in each learner level. Writes
<repo>/data/stats.json.gz:

  {"lv": {"초": [keys], "중": [keys], "고": [keys]}}   # keys of words at each level (best level of the page)

Only 기초사전 (the learner dictionary) is used, so the numbers count words a learner meets. Run after parse.py:
    ~/projects/ai-tool-venv/bin/python3 tools/stats_data.py
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
import build  # noqa: E402  (to_key, HAN, LEVEL_SCORE, write_json)

IN = os.path.join(build.DEFAULT_IN, "krdict.jsonl")
OUT = os.path.join(build.DEFAULT_OUT, "stats.json.gz")


def main():
    best = {}  # key -> best level (초급 > 중급 > 고급)
    with open(IN, encoding="utf-8") as f:
        for line in f:
            e = json.loads(line)
            key = build.to_key(e["w"])
            level = e.get("level")
            if level in build.LEVEL_SCORE and build.LEVEL_SCORE[level] > build.LEVEL_SCORE.get(best.get(key), 0):
                best[key] = level
    lv = {"초": [], "중": [], "고": []}
    for key, level in sorted(best.items()):
        lv[level[0]].append(key)
    build.write_json(OUT, {"lv": lv})
    print({k: len(v) for k, v in lv.items()}, "->", OUT, os.path.getsize(OUT) // 1024, "KB")


if __name__ == "__main__":
    main()
