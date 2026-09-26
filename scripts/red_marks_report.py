"""
MAIstro red-mark report: for the LAST practice session, list every note the app would have painted red,
which note the clock said was due at that moment, and what the player actually sounded like.

Run on the Pi, inside ~/maistro (no rebuild needed):
    docker compose exec -T backend python - < red_marks_report.py
"""
import glob
import json
import math
import os
import sqlite3
import statistics

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
RED_CONF = 0.7     # the frontend paints a note red from a reading at or above this confidence
TOL = 50.0         # pitch tolerance in cents


def name(freq):
    m = int(round(69 + 12 * math.log2(freq / 440.0)))
    return f"{NOTE_NAMES[m % 12]}{m // 12 - 1}"


def cents(a, b):
    return 1200 * math.log2(a / b)


path = os.getenv("MAISTRO_DB_PATH") or "/app/backend/data/maistro.db"
if not os.path.exists(path):
    found = glob.glob("/app/backend/data/*.db")
    path = found[0] if found else path
db = sqlite3.connect(path)
db.row_factory = sqlite3.Row

last = db.execute("SELECT session_id FROM pitch_data GROUP BY session_id ORDER BY MAX(id) DESC LIMIT 1").fetchone()
if not last:
    raise SystemExit("No pitch data recorded yet. Run a practice session first (and play).")
sid = last["session_id"]
s = db.execute("SELECT * FROM sessions WHERE session_id=?", (sid,)).fetchone()
sheet = db.execute("SELECT notes_json FROM sheets WHERE sheet_id=?", (s["sheet_id"],)).fetchone()
notes = json.loads(sheet["notes_json"])
semis = s["transposition_semitones"]
spq = 60.0 / max(int(s["tempo"] or 120), 1)


def concert(n):
    return n["frequency"] * 2 ** (semis / 12.0)


# position of each note inside its measure (1 = first note), rests skipped
pos_in_measure, counter = {}, {}
for n in notes:
    if n.get("is_rest"):
        continue
    counter[n["measure"]] = counter.get(n["measure"], 0) + 1
    pos_in_measure[n["index"]] = counter[n["measure"]]


def label(i):
    n = notes[i]
    return f"#{i} (m{n['measure']}.{pos_in_measure.get(i, '?')})"


def clock_note(t):
    q = t / spq
    for n in notes:
        if not n.get("is_rest") and n["start_quarter"] <= q < n["start_quarter"] + n["duration_quarter"]:
            return n["index"]
    return None


rows = db.execute(
    "SELECT timestamp, frequency, confidence, expected_freq, cent_diff, note_index FROM pitch_data "
    "WHERE session_id=? ORDER BY timestamp", (sid,)
).fetchall()

first = {}     # note index -> the frames (from the first qualifying one on)
all_by_note = {}  # note index -> every confident-enough frame (>=0.6, matching STATS_MIN_CONFIDENCE),
                   # used only to show what SHARE of a red note's own readings were actually wrong
for r in rows:
    if r["note_index"] is None or r["cent_diff"] is None:
        continue
    if r["confidence"] >= 0.6:
        all_by_note.setdefault(r["note_index"], []).append(r)
    if r["confidence"] >= RED_CONF and abs(r["cent_diff"]) > TOL:
        first.setdefault(r["note_index"], []).append(r)

print(f"session {sid[:8]}  instrument={s['instrument']}  tempo={s['tempo']}  frames={len(rows)}  notes painted red={len(first)}")
print("RED on = note the app painted | clock = note the metronome says is due then | sounds like = other nearby notes with that pitch")
print()
print("wrong share = of this note's own confident (>=0.6) readings, the fraction that were actually")
print("wrong. LOW (e.g. 1/12) means one stray reading painted it red even though the note was mostly")
print("in tune; the practice result would correctly NOT count it as a mistake (it needs a majority).")
print("HIGH means the note really was wrong for most of its length, and should also show up as a")
print("mistake in the practice result -- if it does not, that is worth flagging separately.")
print()
print(f"{'time':>6} {'RED on':<11} {'expects':>7} {'heard':>6} {'clock':<11} {'wrong share':<12} {'sounds like'}")

blamed_ne_clock = advanced = 0
for idx, fr in sorted(first.items(), key=lambda kv: kv[1][0]["timestamp"]):
    t = fr[0]["timestamp"]
    heard = statistics.median(f["frequency"] for f in fr[:10])
    exp = fr[0]["expected_freq"]
    c = clock_note(t)
    like = []
    for j in range(max(0, idx - 3), min(len(notes), idx + 4)):
        if j != idx and not notes[j].get("is_rest") and abs(cents(heard, concert(notes[j]))) <= TOL:
            like.append(label(j))
    if c is not None and c != idx:
        blamed_ne_clock += 1
    if any(int(x[1:].split()[0]) < idx for x in like):
        advanced += 1
    own = all_by_note.get(idx, [])
    wrong_n = sum(1 for f in own if abs(f["cent_diff"]) > TOL) if own else 0
    share = f"{wrong_n}/{len(own)}" if own else "-"
    print(f"{t:6.1f} {label(idx):<11} {name(exp):>7} {name(heard):>6} {(label(c) if c is not None else '-'):<11} {share:<12} {', '.join(like) or '-'}")

print()
print(f"{blamed_ne_clock} of {len(first)} red notes differ from the clock's note (expected when the player is late or early).")
print(f"{advanced} of {len(first)} red notes sound like an EARLIER note: a mark that landed AHEAD of the note that was played.")
