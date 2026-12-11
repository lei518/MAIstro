"""
MAIstro session report: what the backend heard versus what it expected in the LAST practice session.

Run on the Pi, inside ~/maistro:
    docker compose exec -T backend python - < session_report.py
Or locally, from the repository root:
    python scripts/session_report.py
"""
import glob
import math
import os
import sqlite3
import statistics
import sys
from collections import Counter

# Make the backend package importable (thresholds come from backend/settings.py): the
# repository root when run as a file, /app (the container's WORKDIR) when piped in.
_root = (
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if "__file__" in globals()
    else os.getcwd()
)
for _candidate in (_root, "/app"):
    if os.path.isdir(os.path.join(_candidate, "backend")) and _candidate not in sys.path:
        sys.path.insert(0, _candidate)

from backend import settings  # noqa: E402

NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
BUCKET = 0.5      # seconds per table row
MAX_ROWS = 45
RED_CONF = settings.NOTE_VERDICT_CONFIDENCE_MIN  # the frontend only paints a note red at or above this confidence
WRONG = settings.PITCH_WRONG_NOTE_CENTS          # a reading this far off (100 cents) is a wrong note (red)


def midi(f):
    return 69 + 12 * math.log2(f / 440.0)


def name(m):
    m = int(round(m))
    return f"{NOTES[m % 12]}{m // 12 - 1}"


path = os.getenv("MAISTRO_DB_PATH") or str(settings.DB_PATH)
if not os.path.exists(path):
    found = glob.glob("/app/backend/data/*.db")
    path = found[0] if found else path
db = sqlite3.connect(path)
db.row_factory = sqlite3.Row

last = db.execute(
    "SELECT session_id FROM pitch_data GROUP BY session_id ORDER BY MAX(id) DESC LIMIT 1"
).fetchone()
if not last:
    raise SystemExit("No pitch data recorded yet. Run a practice session first (and play).")
sid = last["session_id"]
s = db.execute("SELECT * FROM sessions WHERE session_id=?", (sid,)).fetchone()
rows = db.execute(
    "SELECT timestamp, frequency, confidence, expected_freq, cent_diff, note_index "
    "FROM pitch_data WHERE session_id=? ORDER BY timestamp", (sid,)
).fetchall()
mist = db.execute("SELECT COUNT(*) c FROM mistakes WHERE session_id=?", (sid,)).fetchone()["c"]

print(f"session {sid[:8]}  instrument={s['instrument']}  transposition={s['transposition_semitones']:+d} semitones  "
      f"tempo={s['tempo']}  frames={len(rows)}  mistakes_logged={mist}")
print(f"first frame at {rows[0]['timestamp']:.1f}s, last at {rows[-1]['timestamp']:.1f}s")

# expected (concert) pitch of every note index, from the frames themselves
exp_by_idx = {}
for r in rows:
    if r["note_index"] is not None and r["expected_freq"]:
        exp_by_idx.setdefault(r["note_index"], round(midi(r["expected_freq"])))

buckets = {}
for r in rows:
    buckets.setdefault(int(r["timestamp"] // BUCKET), []).append(r)

table, same, prev, nxt, other, offs = [], 0, 0, 0, 0, []
for b in sorted(buckets):
    fr = buckets[b]
    heard = [round(midi(r["frequency"])) for r in fr if r["confidence"] >= 0.3 and r["frequency"] > 0]
    exp = [round(midi(r["expected_freq"])) for r in fr if r["expected_freq"]]
    idxs = [r["note_index"] for r in fr if r["note_index"] is not None]
    if not heard:
        continue
    h = Counter(heard).most_common(1)[0][0]
    e = Counter(exp).most_common(1)[0][0] if exp else None
    idx = Counter(idxs).most_common(1)[0][0] if idxs else None
    cents = [r["cent_diff"] for r in fr if r["cent_diff"] is not None]
    conf = statistics.mean(r["confidence"] for r in fr)
    red = sum(1 for r in fr if r["confidence"] >= RED_CONF and r["cent_diff"] is not None and abs(r["cent_diff"]) > WRONG)
    if e is not None:
        offs.append(h - e)
        if h == e:
            same += 1
        elif idx is not None and exp_by_idx.get(idx - 1) == h:
            prev += 1
        elif idx is not None and exp_by_idx.get(idx + 1) == h:
            nxt += 1
        else:
            other += 1
    table.append((b * BUCKET, name(e) if e is not None else "-", name(h),
                  statistics.mean(cents) if cents else float("nan"), conf, red, len(fr)))

n = same + prev + nxt + other
print()
if n:
    print(f"Heard note vs expected note ({n} half-second slots with sound):")
    print(f"  same note      {100*same/n:5.1f}%")
    print(f"  previous note  {100*prev/n:5.1f}%   <- large = player LATE (or clock behind)")
    print(f"  next note      {100*nxt/n:5.1f}%   <- large = player EARLY")
    print(f"  something else {100*other/n:5.1f}%   <- large = wrong notes, or wrong instrument / transposition")
    print(f"  median offset heard-expected: {statistics.median(offs):+.0f} semitones (0 is right; +-2 hints at a wrong instrument)")
print()
print(f"{'time':>6} {'expect':>6} {'heard':>6} {'cents':>7} {'conf':>5} {'red-qualifying/frames':>22}")
for t, e, h, c, cf, red, k in table[:MAX_ROWS]:
    mark = "  <== would be RED" if red else ""
    print(f"{t:6.1f} {e:>6} {h:>6} {c:7.0f} {cf:5.2f} {red:>10}/{k:<4}{mark}")
if len(table) > MAX_ROWS:
    print(f"... {len(table) - MAX_ROWS} more rows not shown")
