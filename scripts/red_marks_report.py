"""
MAIstro red-mark report: for the LAST practice session (or the session id given as the first
argument), list every note the app painted red, which note the clock said was due at that moment
and what the player actually sounded like, then check that the red marks and the practice result
agree.

Three sets are compared:
  live red    -- notes the frontend painted red DURING play: an independent replay of
                 Controls.jsx recordNoteVerdictFrame over the stored frames, in arrival order;
  final red   -- notes left red on the score AFTER the session finishes (the frontend repaints
                 from GET /stats note_verdicts);
  counted     -- notes the practice result counted as wrong (mistakes_count, and the notes listed
                 under difficult_measures).
It also prints final missed: the notes marked missed (grey, hollow) after the session finishes,
which must number notes_missed.
final red and counted must be identical, and mistakes_count must equal their size. No note may be
both red (live or final) and missed: wrong outranks missed. live red may differ from final red only
for notes outside a Targeted Practice session's measures (it is judged only on those); each such
note is listed with its final verdict.

Run on the Pi, inside ~/maistro (it imports the backend package, so the backend container must be
running a build that includes db.py note_verdicts):
    docker compose exec -T backend python - < red_marks_report.py
Or locally, from the repository root:
    python scripts/red_marks_report.py [session_id]
The exit status is 1 if final red and counted disagree.
"""
import glob
import json
import math
import os
import sqlite3
import statistics
import sys

# Make the backend package importable: the repository root when run as a file, /app (the
# container's WORKDIR) when piped in through stdin.
_root = (
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if "__file__" in globals()
    else os.getcwd()
)
for _candidate in (_root, "/app"):
    if os.path.isdir(os.path.join(_candidate, "backend")) and _candidate not in sys.path:
        sys.path.insert(0, _candidate)

from backend import settings  # noqa: E402
from backend.db import Database  # noqa: E402
from backend.practice_rules import scoped_session_stats  # noqa: E402

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
RED_CONF = settings.NOTE_VERDICT_CONFIDENCE_MIN   # a reading counts toward a mark at or above this
TOL = settings.PITCH_TOLERANCE_CENTS               # in tune within this many cents
WRONG = settings.PITCH_WRONG_NOTE_CENTS            # a different note beyond this many cents
RUN_WRONG = settings.NOTE_VERDICT_CONSECUTIVE_WRONG
RUN_AMBER = settings.NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE


def name(freq):
    m = int(round(69 + 12 * math.log2(freq / 440.0)))
    return f"{NOTE_NAMES[m % 12]}{m // 12 - 1}"


def cents(a, b):
    return 1200 * math.log2(a / b)


path = os.getenv("MAISTRO_DB_PATH") or str(settings.DB_PATH)
if not os.path.exists(path):
    found = glob.glob("/app/backend/data/*.db")
    path = found[0] if found else path
db = sqlite3.connect(path)
db.row_factory = sqlite3.Row

if len(sys.argv) > 1 and sys.argv[1] not in ("", "-"):
    sid = sys.argv[1]
else:
    last = db.execute("SELECT session_id FROM pitch_data GROUP BY session_id ORDER BY MAX(id) DESC LIMIT 1").fetchone()
    if not last:
        raise SystemExit("No pitch data recorded yet. Run a practice session first (and play).")
    sid = last["session_id"]
s = db.execute("SELECT * FROM sessions WHERE session_id=?", (sid,)).fetchone()
if s is None:
    raise SystemExit(f"No session {sid} in {path}.")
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


# Arrival order: pitch_data.id is the order the frames were sent to the frontend.
rows = db.execute(
    "SELECT timestamp, frequency, confidence, expected_freq, cent_diff, note_index FROM pitch_data "
    "WHERE session_id=? ORDER BY id", (sid,)
).fetchall()

# ---- Replay of Controls.jsx recordNoteVerdictFrame (kept independent of db.py on purpose) ----
TIER = {"wrong": 3, "out_of_tune_high": 2, "out_of_tune_low": 2}
streaks = {}       # note index -> [amber streak, red streak]
live = {}          # note index -> sticky live verdict
red_frames = {}    # note index -> frames of the run that turned it red
run = {}           # note index -> frames of the current red run
all_by_note = {}   # note index -> every reading >= STATS_MIN_CONFIDENCE (0.6), for the share column
for r in rows:
    idx = r["note_index"]
    if idx is None or r["cent_diff"] is None:
        continue
    if r["confidence"] >= 0.6:
        all_by_note.setdefault(idx, []).append(r)
    if r["confidence"] < RED_CONF:
        continue
    c = r["cent_diff"]
    if abs(c) <= TOL:
        streaks[idx] = [0, 0]
        run[idx] = []
        continue
    amber, red = streaks.get(idx, [0, 0])
    amber += 1
    if abs(c) > WRONG:
        red += 1
        run.setdefault(idx, []).append(r)
    streaks[idx] = [amber, red]
    if red >= RUN_WRONG:
        verdict = "wrong"
    elif amber >= RUN_AMBER:
        verdict = "out_of_tune_high" if c > 0 else "out_of_tune_low"
    else:
        continue
    if TIER[verdict] > TIER.get(live.get(idx), 0):
        live[idx] = verdict
        if verdict == "wrong":
            red_frames[idx] = list(run[idx])

live_red = {i for i, v in live.items() if v == "wrong"}

print(f"session {sid[:8]}  instrument={s['instrument']}  tempo={s['tempo']}  frames={len(rows)}  notes painted red live={len(live_red)}")
print(f"rule: {RUN_WRONG} consecutive readings at confidence >= {RED_CONF:g} more than {WRONG:g} cents off = red")
print("RED on = note the app painted | clock = note the metronome says is due then | sounds like = other nearby notes with that pitch")
print("wrong share = of this note's own readings at confidence >= 0.6, how many were more than "
      f"{WRONG:g} cents off (for information; it no longer decides the result)")
print()
print(f"{'time':>6} {'RED on':<11} {'expects':>7} {'heard':>6} {'clock':<11} {'wrong share':<12} {'sounds like'}")

blamed_ne_clock = advanced = 0
for idx, fr in sorted(red_frames.items(), key=lambda kv: kv[1][0]["timestamp"]):
    t = fr[0]["timestamp"]
    heard = statistics.median(f["frequency"] for f in fr[:10])
    exp = fr[0]["expected_freq"]
    c = clock_note(t)
    like = []
    for j in range(max(0, idx - 3), min(len(notes), idx + 4)):
        if j != idx and not notes[j].get("is_rest") and abs(cents(heard, concert(notes[j]))) <= TOL:
            like.append((j, label(j)))
    if c is not None and c != idx:
        blamed_ne_clock += 1
    if any(j < idx for j, _ in like):
        advanced += 1
    own = all_by_note.get(idx, [])
    wrong_n = sum(1 for f in own if abs(f["cent_diff"]) > WRONG) if own else 0
    share = f"{wrong_n}/{len(own)}" if own else "-"
    print(f"{t:6.1f} {label(idx):<11} {name(exp):>7} {name(heard):>6} {(label(c) if c is not None else '-'):<11} {share:<12} {', '.join(x for _, x in like) or '-'}")

print()
print(f"{blamed_ne_clock} of {len(live_red)} red notes differ from the clock's note (expected when the player is late or early).")
print(f"{advanced} of {len(live_red)} red notes sound like an EARLIER note: a mark that landed AHEAD of the note that was played.")

# ---- Agreement with the practice result -------------------------------------------------
stats = scoped_session_stats(Database(path), sid)
verdicts = stats.get("note_verdicts")
print()
if verdicts is None:
    print("The backend runs in STATS_MODE=frame: there are no per-note verdicts to compare.")
    raise SystemExit(0)

final_red = {int(i) for i, v in verdicts.items() if v == "wrong"}
final_missed = {int(i) for i, v in verdicts.items() if v == "missed"}
counted = {int(i) for d in stats["difficult_measures"] for i in d["notes"]}
acc = stats["pitch_accuracy"] * 100


def fmt(indices):
    return ", ".join(label(i) for i in sorted(indices)) or "(none)"


print(f"Practice result: accuracy {acc:.0f}%, mistakes_count={stats['mistakes_count']}")
print(f"  live red  ({len(live_red)}): {fmt(live_red)}")
print(f"  final red ({len(final_red)}): {fmt(final_red)}")
print(f"  counted   ({len(counted)}): {fmt(counted)}   (notes in difficult_measures)")
print(f"  final missed ({len(final_missed)}): {fmt(final_missed)}   (notes_missed={stats['notes_missed']})")
for i in sorted(live_red - final_red):
    print(f"  {label(i)} was red live; final verdict: {verdicts.get(str(i), verdicts.get(i, 'not in scope'))}")
for i in sorted(final_red - live_red):
    print(f"  {label(i)} is wrong in the result but was not red live")

red_and_missed = (live_red | final_red) & final_missed
for i in sorted(red_and_missed):
    print(f"  {label(i)} is BOTH red and missed")

ok = final_red == counted and len(final_red) == stats["mistakes_count"]
missed_ok = not red_and_missed and len(final_missed) == stats["notes_missed"]
print()
print("OK: the notes left red on the score are exactly the notes counted as mistakes."
      if ok else "MISMATCH: the red marks and the practice result disagree.")
print("OK: no note is both red and missed, and the missed marks match notes_missed."
      if missed_ok else "MISMATCH: a note is both red and missed, or the missed marks disagree with notes_missed.")
raise SystemExit(0 if ok and missed_ok else 1)
