"""Rule-based practice analysis shared by the MCP server and the AI Practice Coach.

scoped_session_stats() mirrors GET /stats/{session_id} in main.py, so the numbers an AI
model sees through MCP are exactly the numbers the musician sees on the result screen
(including Targeted Practice sessions that are only judged on selected measures).

repeatedly_missed_measures() is the habit rule: a measure with missed notes in at least
HABIT_MIN_SESSIONS of the last HABIT_WINDOW comparable sessions of the same sheet.

rule_based_plan() is the deterministic practice plan. The AI coach falls back to it
whenever the local LLM is unavailable, too slow, or returns something unusable, so the
result screen always has a recommendation.
"""
from collections import Counter
from typing import Any, Optional

MIN_TEMPO = 40   # metronome range
MAX_TEMPO = 200

# Habit rule: a measure skipped in HABIT_MIN_SESSIONS or more of the last HABIT_WINDOW
# comparable sessions (this one included) gets its own plan step.
HABIT_WINDOW = 3
HABIT_MIN_SESSIONS = 2


def _note_index_filter(db, session: dict[str, Any]) -> tuple[Optional[set[int]], Optional[set[int]]]:
    """(note_index_filter, wanted_measures) for a session, scoped like GET /stats: both
    Targeted Practice modes are judged only on their measures (db.target_measures)."""
    return db.target_note_filter(session), db.target_measures(session)


def scoped_session_stats(db, session_id: str) -> Optional[dict[str, Any]]:
    """Session stats + difficult measures, scoped exactly like GET /stats/{session_id},
    plus repeatedly_missed_measures (the habit rule, see below)."""
    session = db.get_session(session_id)
    if not session:
        return None

    target_scope = db.get_target_scope(session)
    note_index_filter, wanted_measures = _note_index_filter(db, session)

    stats = db.compute_session_stats(session_id, note_index_filter)
    difficult = db.difficult_measures(session_id)
    if wanted_measures is not None:
        difficult = [d for d in difficult if d["measure"] in wanted_measures]

    stats["difficult_measures"] = difficult
    stats["sheet_id"] = session.get("sheet_id")
    stats["tempo"] = session.get("tempo")
    stats["instrument"] = session.get("instrument")
    stats["target_scope"] = target_scope  # None = full piece
    stats["repeatedly_missed_measures"] = repeatedly_missed_measures(db, session, stats)
    return stats


def _measure_of(db, sheet_id: Optional[str]) -> dict[int, Any]:
    return {index: note.get("measure") for index, note in _sheet_notes(db, sheet_id).items()}


def missed_measures(db, session: dict[str, Any], stats: Optional[dict[str, Any]] = None) -> set[int]:
    """Measures with at least one note whose final verdict is 'missed' in this session,
    scoped like GET /stats. Pass the session's scoped stats to reuse its note_verdicts."""
    verdicts = (stats or {}).get("note_verdicts")
    if verdicts is not None:
        missed = {int(i) for i, v in verdicts.items() if v == "missed"}
    else:
        note_index_filter, _ = _note_index_filter(db, session)
        missed = db.note_verdicts(session["session_id"], note_index_filter=note_index_filter)["missed"]
    measure_of = _measure_of(db, session.get("sheet_id"))
    return {measure_of[i] for i in missed if isinstance(measure_of.get(i), int)}


def repeatedly_missed_measures(db, session: dict[str, Any], stats: Optional[dict[str, Any]] = None) -> list[int]:
    """Measures with missed notes in at least HABIT_MIN_SESSIONS of the last HABIT_WINDOW
    comparable sessions of the same sheet: this session plus the newest earlier finished
    ones. Comparable follows progress_facts' rule, made stricter: a full-piece session is
    only compared with full-piece sessions, and a Targeted Practice session only with
    Targeted Practice sessions of exactly the same measures."""
    scope = db.target_measures(session)
    earlier = [
        other
        for other in db.earlier_finished_sessions(
            session.get("sheet_id"), session["session_id"], session.get("started_at") or "~"
        )
        if db.target_measures(other) == scope
    ][: HABIT_WINDOW - 1]

    counts: Counter = Counter(missed_measures(db, session, stats))
    for other in earlier:
        counts.update(missed_measures(db, other))
    return sorted(m for m, c in counts.items() if c >= HABIT_MIN_SESSIONS)


def _measure_list(measures: list[int]) -> str:
    names = [str(m) for m in measures]
    if len(names) == 1:
        return f"measure {names[0]}"
    return "measures " + ", ".join(names[:-1]) + f" and {names[-1]}"


def clamp_tempo(value: Any, fallback: int = 100) -> int:
    try:
        tempo = int(round(float(value)))
    except (TypeError, ValueError):
        tempo = fallback
    return max(MIN_TEMPO, min(MAX_TEMPO, tempo))


def rule_based_plan(stats: dict[str, Any]) -> dict[str, Any]:
    """Deterministic practice plan in the same shape the AI coach produces."""
    accuracy_pct = (stats.get("pitch_accuracy") or 0.0) * 100
    tempo = clamp_tempo(stats.get("tempo") or 100)
    difficult = stats.get("difficult_measures") or []
    focus = [d["measure"] for d in difficult[:3] if isinstance(d.get("measure"), int)]
    missed = stats.get("notes_missed") or 0

    if accuracy_pct >= 90:
        suggested = clamp_tempo(tempo + 5)
        summary = f"Strong session at {accuracy_pct:.0f}% accuracy."
        steps = ["Play the full piece once more at the same tempo to confirm the result.",
                 f"If accuracy stays above 90%, raise the tempo to {suggested} BPM."]
    elif accuracy_pct >= 75:
        suggested = clamp_tempo(tempo - 10)
        summary = f"Accuracy was {accuracy_pct:.0f}%, acceptable but not yet stable."
        steps = [f"Practice the most difficult measures at {suggested} BPM.",
                 "Once they are clean twice in a row, play them in context with one measure before and after."]
    else:
        suggested = clamp_tempo(tempo - 20)
        summary = f"Accuracy was {accuracy_pct:.0f}%, so this piece needs slow, focused practice."
        steps = [f"Slow down to {suggested} BPM.",
                 "Isolate one difficult measure at a time until it is clean before moving on."]

    # Wrong notes and missed notes are different problems with different fixes: a wrong
    # note is a PITCH problem (fingering, intonation, reading the note), a missed note is a
    # TIMING problem (a late entry, a breath in the wrong place, losing your place).
    if focus:
        top = difficult[0]
        steps.insert(0, f"Start with measure {top['measure']}, which had the most wrong notes "
                        f"({top['mistakes']}); check the fingering and pitch of each one slowly.")
    habit = stats.get("repeatedly_missed_measures") or []
    if habit:
        steps.insert(1 if focus else 0,
                     f"You've been skipping notes in {_measure_list(habit)}. "
                     "Count it slowly and play through it at a lower tempo.")
    if missed:
        noun = "note was" if missed == 1 else "notes were"
        steps.append(f"{missed} {noun} not played at all. That is a timing problem, not a pitch "
                     "one: count the rests, plan your breaths, and keep your place in the score.")
    if stats.get("mistakes_count") == 0 and (stats.get("pitch_frames_count") or 0) > 0:
        # mistakes_count counts the notes left red on the score (db.py's note_verdicts).
        steps.append("No wrong notes were detected.")

    return {
        "summary": summary,
        "focus_measures": focus,
        "suggested_tempo": suggested,
        "steps": steps[:5],
        "encouragement": "Keep practicing in short, focused sessions.",
    }


# ------------------------------------------------------------------ readable views for AI
# The database stores note *indices* and raw frequencies. A language model shown those
# repeats them to the musician ("focus on note 58"), which means nothing on the score.
# These helpers convert them into what a musician sees: measure numbers, written note
# names (as printed on the sheet), and whole-number cents.

def _sheet_notes(db, sheet_id: Optional[str]) -> dict[int, dict[str, Any]]:
    from .db import decode_notes_json
    if not sheet_id:
        return {}
    return {int(n["index"]): n for n in decode_notes_json(db.get_sheet(sheet_id))}


def readable_difficult_measures(db, sheet_id: Optional[str], difficult: list[dict[str, Any]]) -> list[dict[str, Any]]:
    notes = _sheet_notes(db, sheet_id)
    out = []
    for item in difficult:
        names = [notes[i]["name"] for i in item.get("notes") or [] if i in notes and not notes[i].get("is_rest")]
        out.append({
            "measure": item["measure"],
            "mistakes": item["mistakes"],
            "missed": item.get("missed", 0),
            "avg_cents_off": int(round(item.get("avg_abs_cents") or 0)),
            "notes_in_measure": names,
        })
    return out


def readable_mistakes(db, sheet_id: Optional[str], mistakes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    # NOTE: three paths render a mistake row -- Controls.jsx's two "Recent
    # Issues" popovers (practice panel and the compact toolbar), which now share
    # one MistakeRow component, and this function (AI coach / MCP tools). All
    # three show the same facts: expected note and played note, both at CONCERT
    # pitch (what the microphone hears), plus signed cents and sharp/flat. The
    # written note is added here only so the coach can name it as printed on the
    # score. Callers pass only mistakes on notes whose verdict is 'wrong' (db.py's
    # wrong_note_indices), and Controls.jsx trims its lists to the same notes when
    # a session finishes, so all three list exactly the notes left red on the score.
    from .utils import frequency_to_note_name

    notes = _sheet_notes(db, sheet_id)
    out = []
    for m in mistakes:
        note = notes.get(m.get("note_index"))
        cents = m.get("cent_diff")
        actual_freq = m.get("actual_freq")
        expected_freq = m.get("expected_freq")
        out.append({
            "measure": note.get("measure") if note else None,
            "written_note": note.get("name") if note else None,
            # Concert pitch, like played_note: for a transposing instrument the written
            # note is a different name from the pitch the player was meant to sound, so
            # comparing written_note with played_note would report a correct note as wrong.
            "expected_note": (
                frequency_to_note_name(expected_freq)
                if expected_freq is not None
                else None
            ),
            # "You played G#4 instead of A4" is more actionable for the coach to say than
            # the expected note alone -- actual_freq already existed on every mistake row,
            # just never converted to a name here (same frequency_to_note_name conversion
            # pitch_update/the mistake WS message already use).
            "played_note": (
                frequency_to_note_name(actual_freq)
                if actual_freq is not None
                else None
            ),
            "cents_off": int(round(cents)) if cents is not None else None,
            "direction": ("sharp" if cents > 0 else "flat") if cents else None,
        })
    return out


def readable_session(db, stats: dict[str, Any], mistakes: list[dict[str, Any]]) -> dict[str, Any]:
    """Session stats as a musician would describe them (used by the MCP tools)."""
    sheet_id = stats.get("sheet_id")
    view = {k: v for k, v in stats.items() if k not in ("difficult_measures", "pitch_frames_count", "note_verdicts")}
    view["pitch_accuracy_percent"] = int(round((view.pop("pitch_accuracy", None) or 0) * 100))
    view["difficult_measures"] = readable_difficult_measures(db, sheet_id, stats.get("difficult_measures") or [])
    view["recent_mistakes"] = readable_mistakes(db, sheet_id, mistakes)
    return view


def progress_facts(db, session_id: str, stats: dict[str, Any]) -> dict[str, Any]:
    """Facts computed by MAIstro (not the model): this session vs the previous comparable
    session of the same piece. A Targeted Practice session is only compared with another
    Targeted Practice session, and a full-piece session with a full-piece one, because
    their accuracies are measured over different sets of notes."""
    current = int(round((stats.get("pitch_accuracy") or 0) * 100))
    targeted = stats.get("target_scope") is not None
    facts: dict[str, Any] = {
        "accuracy_percent": current,
        "tempo_bpm": stats.get("tempo"),
        "wrong_notes": stats.get("mistakes_count"),
        "missed_notes": stats.get("notes_missed"),
        "measures_skipped_repeatedly": stats.get("repeatedly_missed_measures") or [],
        "practice_type": "targeted practice of selected measures" if targeted else "full piece",
    }
    earlier = [
        h for h in db.get_practice_history()
        if h.get("sheet_id") == stats.get("sheet_id") and h.get("session_id") != session_id
        and (h.get("started_at") or "") < (stats.get("started_at") or "~")
    ]
    comparable = []
    for h in earlier:  # newest first
        other = db.get_session(h["session_id"]) or {}
        if (db.get_target_scope(other) is not None) == targeted:
            comparable.append(h)
    facts["earlier_comparable_sessions"] = len(comparable)
    if comparable:
        previous = comparable[0]
        prev_pct = int(round((previous.get("pitch_accuracy") or 0) * 100))
        facts["previous_session_accuracy_percent"] = prev_pct
        facts["previous_session_tempo_bpm"] = previous.get("tempo")
        facts["change_in_accuracy_points"] = current - prev_pct
    return facts
