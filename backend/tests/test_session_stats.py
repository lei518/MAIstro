"""compute_session_stats with synthetic pitch_data: the per-note verdict behind the accuracy
figure must be the same rule that paints a note red on the score (db.py replay_note_verdict,
mirroring Controls.jsx recordNoteVerdictFrame), so red marks and mistakes always agree.

Run from the repository root:  python -m pytest backend/tests
"""
import json

import pytest

from backend import settings
from backend.db import Database, replay_note_verdict, wrong_note_indices
from backend.practice_rules import (
    readable_mistakes,
    repeatedly_missed_measures,
    rule_based_plan,
    scoped_session_stats,
)

TEMPO = 60  # one quarter note = one second, so note i sounds from i s to i+1 s

# Cent offsets for each pitch tier, derived from the live thresholds.
IN_TUNE = settings.PITCH_TOLERANCE_CENTS / 5
OUT_OF_TUNE = (settings.PITCH_TOLERANCE_CENTS + settings.PITCH_WRONG_NOTE_CENTS) / 2
WRONG = settings.PITCH_WRONG_NOTE_CENTS + 50

CONFIDENT = min(1.0, settings.NOTE_VERDICT_CONFIDENCE_MIN + 0.1)   # counts for the red mark
STATS_ONLY = 0.65     # >= STATS_MIN_CONFIDENCE (0.6) but below NOTE_VERDICT_CONFIDENCE_MIN (0.7)
LOW = 0.4             # heard (>= PITCH_CONFIDENCE_MIN) but too unconfident to judge


def make_db(tmp_path, note_count, per_measure=1):
    db = Database(tmp_path / "maistro.db")
    notes = [
        {
            "index": i,
            "name": "A4",
            "frequency": 440.0,
            "start_quarter": float(i),
            "duration_quarter": 1.0,
            "is_rest": False,
            "measure": i // per_measure + 1,
        }
        for i in range(note_count)
    ]
    db.insert_sheet({
        "sheet_id": "sheet",
        "filename": "test.musicxml",
        "notes_count": note_count,
        "duration_seconds": float(note_count),
        "difficulty_score": 0.0,
        "musicxml_data": "",
        "notes_json": json.dumps(notes),
        "uploaded_at": "2026-01-01T00:00:00Z",
    })
    db.create_session({
        "session_id": "s",
        "sheet_id": "sheet",
        "tempo": TEMPO,
        "enable_metronome": 0,
        "enable_feedback": 1,
        "started_at": "2026-01-01T00:00:00Z",
    })
    return db


def add_session(db, session_id, started_at, target_scope=None):
    db.create_session({
        "session_id": session_id,
        "sheet_id": "sheet",
        "tempo": TEMPO,
        "enable_metronome": 0,
        "enable_feedback": 1,
        "target_scope": target_scope,
        "started_at": started_at,
    })


def play(db, note_index, readings, start=None, session_id="s"):
    """Insert one note's readings, in order, 0.08 s apart inside the note's own second.
    readings: (cents, confidence) pairs. Also logs a mistake row for every wrong reading
    that main.py would log (confidence >= PITCH_CONFIDENCE_MIN)."""
    t0 = float(note_index if start is None else start) + 0.1
    for k, (cents, confidence) in enumerate(readings):
        t = t0 + 0.08 * k
        db.insert_pitch_frame(session_id, t, 440.0, confidence, 440.0, cents, note_index)
        if confidence >= settings.PITCH_CONFIDENCE_MIN and abs(cents) > settings.PITCH_WRONG_NOTE_CENTS:
            db.insert_mistake(session_id, note_index, 440.0, 520.0, cents, t)


def in_tune(n=10):
    return [(IN_TUNE, CONFIDENT)] * n


@pytest.fixture
def session(tmp_path):
    """Six notes, one of each kind the spec names."""
    db = make_db(tmp_path, 6)
    play(db, 0, in_tune())                                      # clean
    # (a) a short wrong stretch: 2 consecutive confident wrong readings out of 10
    play(db, 1, in_tune(4) + [(WRONG, CONFIDENT)] * 2 + in_tune(4))
    # (b) a single stray wrong reading
    play(db, 2, in_tune(5) + [(WRONG, CONFIDENT)] + in_tune(4))
    # (c) out of tune for the whole note, never a different note
    play(db, 3, [(OUT_OF_TUNE, CONFIDENT)] * 10)
    # (d) uncertain: heard, but every reading below STATS_MIN_CONFIDENCE
    play(db, 4, [(WRONG, LOW)] * 10)
    # (d) missed: nothing at all for note 5
    return db


def test_short_wrong_stretch_counts_as_mistake(session):
    stats = session.compute_session_stats("s")
    verdicts = stats["note_verdicts"]

    assert verdicts[1] == "wrong"                     # (a) red AND counted
    assert stats["mistakes_count"] == 1
    assert stats["pitch_accuracy"] < 1.0


def test_single_stray_wrong_reading_is_not_wrong(session):
    stats = session.compute_session_stats("s")

    assert replay_note_verdict([IN_TUNE] * 5 + [WRONG] + [IN_TUNE] * 4) is None   # (b) not red
    assert stats["note_verdicts"][2] == "correct"                                  # (b) not wrong


def test_out_of_tune_only_is_amber_not_a_mistake(session):
    stats = session.compute_session_stats("s")

    assert stats["note_verdicts"][3] == "out_of_tune_high"   # (c) amber on the score
    assert 3 not in wrong_note_indices(stats)                # not a mistake


def test_uncertain_and_missed_keep_their_treatment(session):
    stats = session.compute_session_stats("s")
    verdicts = stats["note_verdicts"]

    assert verdicts[4] == "uncertain"
    assert verdicts[5] == "missed"
    assert stats["notes_total"] == 6
    assert stats["notes_uncertain"] == 1
    assert stats["notes_missed"] == 1
    # uncertain is excluded from the ratio; missed and wrong count against it:
    # scored_total = 6 - 1 = 5, correct = 5 - 1 missed - 1 wrong = 3.
    assert stats["notes_correct"] == 3
    assert stats["pitch_accuracy"] == pytest.approx(3 / 5)
    assert stats["pitch_accuracy_lower_bound"] == pytest.approx(3 / 6)
    assert stats["pitch_accuracy_upper_bound"] == pytest.approx(4 / 6)


def test_full_verdict_map(session):
    assert session.compute_session_stats("s")["note_verdicts"] == {
        0: "correct",
        1: "wrong",
        2: "correct",
        3: "out_of_tune_high",
        4: "uncertain",
        5: "missed",
    }


def test_difficult_measures_and_coach_use_the_same_verdicts(session):
    stats = scoped_session_stats(session, "s")

    assert stats["difficult_measures"] == [
        {"measure": 2, "mistakes": 1, "missed": 0, "avg_abs_cents": pytest.approx(
            (8 * IN_TUNE + 2 * WRONG) / 10), "notes": [1]}
    ]

    # Every wrong reading at >= PITCH_CONFIDENCE_MIN was logged (notes 1, 2 and the
    # uncertain note 4), but only the note counted as wrong may be reported.
    mistakes = session.get_recent_mistakes("s", note_indices=wrong_note_indices(stats))
    assert {m["note_index"] for m in mistakes} == {1}
    assert len(session.get_recent_mistakes("s")) > len(mistakes)

    rows = readable_mistakes(session, "sheet", mistakes)
    assert all(r["measure"] == 2 and r["expected_note"] == "A4" for r in rows)

    plan = rule_based_plan(stats)
    assert plan["steps"][0].startswith("Start with measure 2, which had the most wrong notes (1)")
    # Missed is a separate, timing problem in the plan text.
    assert any("not played at all" in step and "timing" in step for step in plan["steps"])


def test_wrong_run_needs_confident_readings(tmp_path):
    db = make_db(tmp_path, 1)
    # Wrong for most of the note but only at a confidence the live mark ignores: not red,
    # so not a mistake either (the old majority rule would have called it wrong).
    play(db, 0, [(WRONG, STATS_ONLY)] * 8 + in_tune(2))

    stats = db.compute_session_stats("s")
    assert stats["note_verdicts"] == {0: "correct"}
    assert stats["mistakes_count"] == 0


def test_wrong_with_few_readings_is_still_a_mistake(tmp_path):
    db = make_db(tmp_path, 1)
    play(db, 0, [(WRONG, CONFIDENT)] * 2)   # fewer than STATS_MIN_FRAMES, but painted red

    stats = db.compute_session_stats("s")
    assert stats["note_verdicts"] == {0: "wrong"}
    assert stats["mistakes_count"] == 1
    assert stats["notes_insufficient_frames"] == 0
    assert stats["pitch_accuracy"] == 0.0


def test_red_note_that_is_also_missed_stays_wrong(tmp_path):
    # (a) Note 1 has nothing in its own time window (missed_notes flags it), but readings
    # tagged with its index arrived during note 2's window (attribution drift) and were
    # painted red live. Precedence: wrong > missed.
    db = make_db(tmp_path, 3)
    play(db, 0, in_tune())
    play(db, 1, [(WRONG, CONFIDENT)] * 3, start=2.0)
    play(db, 2, in_tune(), start=2.4)

    sheet = db.get_sheet("sheet")
    assert 1 in db.missed_notes("s", sheet, TEMPO)          # the raw overlap exists

    stats = db.compute_session_stats("s")
    assert stats["note_verdicts"][1] == "wrong"
    assert stats["mistakes_count"] == 1
    assert stats["notes_missed"] == 0
    assert stats["notes_correct"] == 2
    assert stats["pitch_accuracy"] == pytest.approx(2 / 3)


def test_note_with_nothing_heard_is_missed(tmp_path):
    # (b) Nothing at all while note 1 was due: missed, lowers accuracy, not a mistake.
    db = make_db(tmp_path, 3)
    play(db, 0, in_tune())
    play(db, 2, in_tune())

    stats = db.compute_session_stats("s")
    assert stats["note_verdicts"] == {0: "correct", 1: "missed", 2: "correct"}
    assert stats["notes_missed"] == 1
    assert stats["mistakes_count"] == 0
    assert stats["pitch_accuracy"] == pytest.approx(2 / 3)

    difficult = db.difficult_measures("s")
    assert difficult == []      # still ranked by (and listing) measures with wrong notes


def test_missed_count_per_difficult_measure(tmp_path):
    db = make_db(tmp_path, 3)
    # One measure holding all three notes: one wrong, one missed.
    sheet_notes = json.loads(db.get_sheet("sheet")["notes_json"])
    for note in sheet_notes:
        note["measure"] = 1
    with db.connect() as conn:
        conn.execute("UPDATE sheets SET notes_json=?", (json.dumps(sheet_notes),))
    play(db, 0, in_tune(4) + [(WRONG, CONFIDENT)] * 2 + in_tune(4))
    play(db, 2, in_tune())

    [item] = db.difficult_measures("s")
    assert (item["measure"], item["mistakes"], item["missed"]) == (1, 1, 1)


def test_range_session_is_judged_only_on_its_measures(tmp_path):
    # A measure-range Targeted Practice session never reaches the notes outside its range,
    # so those must not count (or be marked) as missed.
    db = make_db(tmp_path, 4)
    add_session(db, "r", "2026-01-02T00:00:00Z", {
        "mode": "range", "start_measure": 2, "end_measure": 3,
        "segments": [{"start_measure": 2, "end_measure": 3}],
    })
    play(db, 1, in_tune(), session_id="r")
    play(db, 2, in_tune(), session_id="r")

    stats = scoped_session_stats(db, "r")
    assert stats["note_verdicts"] == {1: "correct", 2: "correct"}
    assert stats["notes_total"] == 2
    assert stats["notes_missed"] == 0
    assert stats["pitch_accuracy"] == 1.0


def test_wrong_note_is_not_also_counted_uncertain(tmp_path):
    db = make_db(tmp_path, 2)
    # Note 0's own window only has unconfident readings (uncertain by time window), but a
    # confident wrong run tagged with index 0 arrived during note 1's window. It is wrong,
    # and must not ALSO be excluded from the ratio as uncertain (that double-counted it).
    play(db, 0, [(IN_TUNE, LOW)] * 5)
    play(db, 0, [(WRONG, CONFIDENT)] * 2, start=1.0)
    play(db, 1, [(IN_TUNE, LOW)] * 3, start=1.3)

    stats = db.compute_session_stats("s")
    assert stats["note_verdicts"] == {0: "wrong", 1: "correct"}
    assert stats["notes_uncertain"] == 0
    assert stats["mistakes_count"] == 1
    assert stats["notes_correct"] == 1
    assert stats["pitch_accuracy"] == pytest.approx(1 / 2)


@pytest.mark.parametrize(
    "cents, expected",
    [
        ([WRONG, WRONG], "wrong"),
        ([WRONG, OUT_OF_TUNE, WRONG], "wrong"),         # amber does not reset the red run
        ([WRONG, IN_TUNE, WRONG], None),                # in tune resets it
        ([OUT_OF_TUNE, -OUT_OF_TUNE], "out_of_tune_low"),
        ([-OUT_OF_TUNE, -OUT_OF_TUNE, WRONG, WRONG], "wrong"),   # worst tier wins
        ([OUT_OF_TUNE, OUT_OF_TUNE, -OUT_OF_TUNE, -OUT_OF_TUNE], "out_of_tune_high"),  # sticky
        ([], None),
    ],
)
def test_replay_matches_live_marking_rule(cents, expected):
    assert replay_note_verdict(cents) == expected


# ---- Habit rule: the same measure skipped in 2 of the last 3 comparable sessions --------

def _session_skipping(db, session_id, started_at, skipped, target_scope=None, notes=4):
    """A finished session of the 4-note sheet (measure = index + 1) with the notes in
    `skipped` not played at all."""
    add_session(db, session_id, started_at, target_scope)
    for index in range(notes):
        if index not in skipped:
            play(db, index, in_tune(), session_id=session_id)
    db.finish_session(session_id)


def test_habit_rule_fires_for_2_of_last_3_sessions(tmp_path):
    db = make_db(tmp_path, 4)
    _session_skipping(db, "s1", "2026-01-01T10:00:00Z", {2})
    _session_skipping(db, "s2", "2026-01-02T10:00:00Z", set())
    _session_skipping(db, "s3", "2026-01-03T10:00:00Z", {2})

    stats = scoped_session_stats(db, "s3")
    assert stats["repeatedly_missed_measures"] == [3]

    plan = rule_based_plan(stats)
    assert ("You've been skipping notes in measure 3. Count it slowly and play through it "
            "at a lower tempo.") in plan["steps"]


def test_habit_rule_does_not_fire_for_1_of_3(tmp_path):
    db = make_db(tmp_path, 4)
    _session_skipping(db, "s0", "2026-01-01T09:00:00Z", {2})   # 4th newest: outside the window
    _session_skipping(db, "s1", "2026-01-01T10:00:00Z", {2})
    _session_skipping(db, "s2", "2026-01-02T10:00:00Z", set())
    _session_skipping(db, "s3", "2026-01-03T10:00:00Z", set())

    stats = scoped_session_stats(db, "s3")
    assert stats["repeatedly_missed_measures"] == []
    assert not any("skipping notes" in step for step in rule_based_plan(stats)["steps"])


def test_habit_rule_does_not_compare_targeted_with_full_piece(tmp_path):
    # (d) Measure 3 skipped in a full-piece session and in a Targeted Practice session of
    # measure 3: different scopes, so neither counts toward the other's habit.
    db = make_db(tmp_path, 4)
    targeted = {"mode": "measures", "measures": [3],
                "segments": [{"start_measure": 3, "end_measure": 3}]}
    _session_skipping(db, "full", "2026-01-01T10:00:00Z", {2})
    _session_skipping(db, "t1", "2026-01-02T10:00:00Z", {2}, targeted)

    assert scoped_session_stats(db, "t1")["repeatedly_missed_measures"] == []

    _session_skipping(db, "full2", "2026-01-03T10:00:00Z", set())
    _session_skipping(db, "t2", "2026-01-04T10:00:00Z", {2}, targeted)

    # Two Targeted Practice sessions of the same measures do count together...
    assert scoped_session_stats(db, "t2")["repeatedly_missed_measures"] == [3]
    # ...and a full-piece session still ignores them.
    assert repeatedly_missed_measures(db, db.get_session("full2")) == []


def test_habit_rule_needs_the_same_targeted_measures(tmp_path):
    db = make_db(tmp_path, 4)
    _session_skipping(db, "t1", "2026-01-01T10:00:00Z", {2},
                      {"mode": "measures", "measures": [3, 4]})
    _session_skipping(db, "t2", "2026-01-02T10:00:00Z", {2},
                      {"mode": "measures", "measures": [3]})

    assert scoped_session_stats(db, "t2")["repeatedly_missed_measures"] == []


# ---- Range sessions: clock and scoping ------------------------------------------------

def test_range_mid_piece_played_on_time_has_no_missed_notes(tmp_path):
    """Measures 5-8 of an 8-measure piece (4 one-beat notes per measure), every note played
    on time. The WS clock starts at 0 when the range starts; main.py maps it into piece time
    with model.resolve_targeted_elapsed (both the browser and the hardware source) before
    the frame is stored, so the stored timestamps land in each note's own window."""
    model = pytest.importorskip("backend.model")   # needs numpy/music21 (backend requirements)

    db = make_db(tmp_path, 32, per_measure=4)
    scope = {"mode": "range", "start_measure": 5, "end_measure": 8,
             "segments": [{"start_measure": 5, "end_measure": 8}]}
    add_session(db, "r", "2026-01-02T00:00:00Z", scope)
    notes = json.loads(db.get_sheet("sheet")["notes_json"])
    bounds = [model.measure_time_bounds(notes, TEMPO, 5, 8)]

    raw_times = []
    for k in range(16):                      # the 16 notes of measures 5-8
        for j in range(10):                  # 10 readings across each one-second note
            raw_times.append(k + 0.05 + 0.09 * j)

    for raw in raw_times:
        elapsed = model.resolve_targeted_elapsed(bounds, raw)            # as main.py does
        index = model.expected_note_at_elapsed(notes, elapsed, TEMPO)["index"]
        db.insert_pitch_frame("r", elapsed, 440.0, CONFIDENT, 440.0, IN_TUNE, index)

    stats = scoped_session_stats(db, "r")
    assert stats["notes_total"] == 16
    assert stats["notes_missed"] == 0
    assert stats["mistakes_count"] == 0
    assert stats["pitch_accuracy"] == 1.0
    assert set(stats["note_verdicts"].values()) == {"correct"}

    # Control: had the stored timestamps been the RAW range clock (starting at 0), the
    # notes of measures 5-8 would have had nothing in their windows -- so the test above
    # really depends on the offset.
    with db.connect() as conn:
        conn.execute("UPDATE pitch_data SET timestamp = timestamp - 16 WHERE session_id='r'")
    assert scoped_session_stats(db, "r")["notes_missed"] > 0


def _history_entry(db, session_id):
    return next(h for h in db.get_practice_history() if h["session_id"] == session_id)


@pytest.mark.parametrize("scope", [
    {"mode": "range", "start_measure": 2, "end_measure": 4,
     "segments": [{"start_measure": 2, "end_measure": 4}]},
    {"mode": "measures", "measures": [2, 4],
     "segments": [{"start_measure": 2, "end_measure": 2}, {"start_measure": 4, "end_measure": 4}]},
], ids=["range", "measures"])
def test_history_stats_and_finish_agree_for_targeted_sessions(tmp_path, scope):
    db = make_db(tmp_path, 5)
    add_session(db, "t", "2026-01-02T00:00:00Z", scope)
    # Notes 1, 2, 3 (measures 2-4): one wrong, one missed (note 2 / measure 3 is outside
    # the measures scope, inside the range), one correct. Nothing outside 2-4 is played.
    play(db, 1, in_tune(4) + [(WRONG, CONFIDENT)] * 2 + in_tune(4), session_id="t")
    play(db, 3, in_tune(), session_id="t")

    finished = db.finish_session("t")
    stored = db.get_session("t")
    stats = scoped_session_stats(db, "t")        # what GET /stats and the coach report
    history = _history_entry(db, "t")

    expected_total = 3 if scope["mode"] == "range" else 2
    assert stats["notes_total"] == expected_total
    assert stats["notes_missed"] == (1 if scope["mode"] == "range" else 0)
    assert stats["mistakes_count"] == 1

    for other in (finished, history):
        assert other["pitch_accuracy"] == pytest.approx(stats["pitch_accuracy"])
        assert other["mistakes_count"] == stats["mistakes_count"]
        assert other["notes_missed"] == stats["notes_missed"]
    assert stored["pitch_accuracy"] == pytest.approx(stats["pitch_accuracy"])
    assert stored["mistakes_count"] == stats["mistakes_count"]
    assert stored["stats_version"] == 4


def test_get_stats_endpoint_matches_finish_and_history(tmp_path, monkeypatch):
    """The real GET /stats handler. Needs the full backend requirements (fastapi, mcp,
    ...), so it is skipped where those are not installed; it runs in the backend image."""
    main = pytest.importorskip("backend.main")

    db = make_db(tmp_path, 5)
    add_session(db, "t", "2026-01-02T00:00:00Z", {
        "mode": "range", "start_measure": 2, "end_measure": 3,
        "segments": [{"start_measure": 2, "end_measure": 3}]})
    play(db, 1, in_tune(4) + [(WRONG, CONFIDENT)] * 2 + in_tune(4), session_id="t")
    db.finish_session("t")
    monkeypatch.setattr(main, "db", db)

    response = main.get_stats("t")
    history = _history_entry(db, "t")
    assert response.pitch_accuracy == pytest.approx(history["pitch_accuracy"])
    assert response.mistakes_count == history["mistakes_count"] == 1
    assert response.notes_missed == history["notes_missed"] == 1
    assert db.get_session("t")["pitch_accuracy"] == pytest.approx(response.pitch_accuracy)


# ---- The mixed session used for scripts/red_marks_report.py -----------------------------

def build_mixed_session(db):
    """8 one-second notes of the "s" session, each note's readings kept inside its own time
    window: 0 correct, 1 wrong (short wrong stretch), 2 out of tune, 3 uncertain, 4 missed,
    5 wrong (wrong throughout), 6 correct, 7 missed. Build it into a file with:
        python -m backend.tests.test_session_stats <path-to-new.db>"""
    play(db, 0, in_tune())
    play(db, 1, in_tune(4) + [(WRONG, CONFIDENT)] * 2 + in_tune(4))
    play(db, 2, [(OUT_OF_TUNE, CONFIDENT)] * 10)
    play(db, 3, [(IN_TUNE, LOW)] * 10)
    play(db, 5, [(WRONG, CONFIDENT)] * 10)
    play(db, 6, in_tune())


def test_mixed_session_has_every_verdict(tmp_path):
    db = make_db(tmp_path, 8)
    build_mixed_session(db)

    stats = db.compute_session_stats("s")
    assert stats["note_verdicts"] == {
        0: "correct", 1: "wrong", 2: "out_of_tune_high", 3: "uncertain",
        4: "missed", 5: "wrong", 6: "correct", 7: "missed",
    }
    assert (stats["mistakes_count"], stats["notes_missed"], stats["notes_uncertain"]) == (2, 2, 1)


if __name__ == "__main__":
    import pathlib
    import sys

    target = pathlib.Path(sys.argv[1])
    if target.exists():
        raise SystemExit(f"{target} already exists; pass a new file path.")

    class _Target:   # make_db joins "maistro.db" onto its argument; use the given path
        def __truediv__(self, _name):
            return target

    build_mixed_session(make_db(_Target(), 8))
    print(f"wrote mixed session 's' to {target}")
