"""
Learn from the folders you fixed by hand: suggest limits for folder_rules.json.

Every photo keeps the model's own scores (photos.folder_scores, written by classify_events.py).
For the photos you moved by hand (folder_manual) this compares those scores with the folder you
chose, per main folder and per sub-folder:

  - a photo the model would have got right, but it was not sure enough (it went to review or
    unsorted): the limit may be too strict;
  - a photo the model was sure about but got wrong: the limit is too loose.

For each limit it tries values from 0.30 to 0.95 and picks the one with the fewest mistakes, where
a photo in the wrong folder counts double (you may not notice it) and a photo sent to review counts
once (you only have to click it). A suggestion needs at least MIN_EXAMPLES (default 5) photos.

Nothing is changed: it prints the suggestions (and writes Data/reports/folder-tuning.txt). Put the
ones you like into folder_rules.json, then run "Sorting into folders" again.

Usage (from the ai folder, venv active):
    python tune_folders.py               # every client
    python tune_folders.py --client 17
"""

import os
import re
import sys
from collections import defaultdict

import psycopg2

from paths import DATA_DIR
from scan_exif import load_config
from classify_events import load_rules

MIN_EXAMPLES = int(os.getenv("TUNE_MIN_EXAMPLES", "5"))
TRIES = [round(0.30 + 0.05 * i, 2) for i in range(14)]  # 0.30 .. 0.95
WRONG_COST, REVIEW_COST = 2, 1
DAY = re.compile(r" \d{1,2} [a-z]{3}( \d+)?$")  # "marriage/wedding 14 dec" -> "marriage/wedding"


def split(label):
    label = DAY.sub("", (label or "").strip().lower())
    main, _, sub = label.partition("/")
    return main, sub or None


def best_limit(examples):
    """examples: [(score, right)]. The limit with the lowest cost, and that cost (ties: the lower limit)."""
    def cost(t):
        return sum(WRONG_COST if (s >= t and not ok) else REVIEW_COST if (s < t and ok) else 0 for s, ok in examples)
    return min(((cost(t), t) for t in TRIES))[::-1]


def cost_at(examples, t):
    return sum(WRONG_COST if (s >= t and not ok) else REVIEW_COST if (s < t and ok) else 0 for s, ok in examples)


def collect(rows):
    """rows: (chosen label, folder_scores). Examples per main folder and per (main, sub)."""
    mains, subs = defaultdict(list), defaultdict(list)
    for label, scores in rows:
        if not scores or not scores.get("main"):
            continue
        chosen_main, chosen_sub = split(label)
        if chosen_main in ("review", "unsorted", ""):
            continue  # moved into review by hand: says nothing about the right folder
        main = scores["main"]
        mains[main].append((float(scores.get("main_score") or 0), chosen_main == main))
        if scores.get("sub") and chosen_main == main:
            subs[(main, scores["sub"])].append((float(scores.get("sub_score") or 0), chosen_sub == scores["sub"]))
    return mains, subs


def suggest(rules, mains, subs):
    limits, cats = rules["limits"], rules["categories"]
    lines = []
    for main, ex in sorted(mains.items()):
        now = float(cats.get(main, {}).get("min_confidence", limits["min_confidence"]))
        lines.append(line(f'categories.{main}.min_confidence', now, ex))
    for (main, sub), ex in sorted(subs.items()):
        own = cats.get(main, {}).get("sub_min_confidence", {})
        now = float(own.get(sub, limits["sub_min_confidence"])) if isinstance(own, dict) else float(limits["sub_min_confidence"])
        lines.append(line(f'categories.{main}.sub_min_confidence.{sub}', now, ex))
    return [x for x in lines if x]


def line(name, now, ex):
    right = sum(ok for _, ok in ex)
    head = f"{name}: now {now:.2f}, {len(ex)} photos you sorted ({right} the model's best guess, {len(ex) - right} not)"
    if len(ex) < MIN_EXAMPLES:
        return f"{head}\n    too few photos for a suggestion (needs {MIN_EXAMPLES})"
    best, cost = best_limit(ex)
    was = cost_at(ex, now)
    if best == now or cost >= was:
        return f"{head}\n    keep {now:.2f}"
    return f"{head}\n    suggest {best:.2f}: {was} -> {cost} mistakes (wrong folder counts {WRONG_COST}, review {REVIEW_COST})"


def main():
    args = sys.argv[1:]
    client = int(args[args.index("--client") + 1]) if "--client" in args else None
    conn = psycopg2.connect(**load_config())
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT e.label, p.folder_scores FROM photos p JOIN events e ON e.id = p.event_id "
                "WHERE p.folder_manual AND p.folder_scores IS NOT NULL" + (" AND p.client_id = %s" if client else ""),
                (client,) if client else None,
            )
            rows = cur.fetchall()
    finally:
        conn.close()
    if not rows:
        print("No photos moved by hand yet (with scores). Move photos on the client's \"Check folders\" tab, "
              "or in any folder, then run this again.")
        return
    mains, subs = collect(rows)
    out = [f"{len(rows)} photos you sorted by hand"] + suggest(load_rules(), mains, subs)
    text = "\n".join(out)
    print(text)
    report = DATA_DIR / "reports" / "folder-tuning.txt"
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(text + "\n", encoding="utf-8")
    print(f"\nWritten to {report}. Nothing was changed: put the numbers you like into folder_rules.json.")


if __name__ == "__main__":
    main()
