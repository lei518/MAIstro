"""Rule-based practice analysis shared by the MCP server and the AI Practice Coach.

scoped_session_stats() mirrors GET /stats/{session_id} in main.py, so the numbers an AI
model sees through MCP are exactly the numbers the musician sees on the result screen
(including Targeted Practice sessions that are only judged on selected measures).

rule_based_plan() is the deterministic practice plan. The AI coach falls back to it
whenever the local LLM is unavailable, too slow, or returns something unusable, so the
result screen always has a recommendation.
"""
from typing import Any, Optional

MIN_TEMPO = 40   # metronome range
MAX_TEMPO = 200


def scoped_session_stats(db, session_id: str) -> Optional[dict[str, Any]]:
    """Session stats + difficult measures, scoped exactly like GET /stats/{session_id}."""
    session = db.get_session(session_id)
    if not session:
        return None

    target_scope = db.get_target_scope(session)
    note_index_filter = None
    wanted_measures: Optional[set[int]] = None

    if target_scope and target_scope.get("mode") == "measures":
        sheet = db.get_sheet(session["sheet_id"])
        note_index_filter = db.note_indices_for_measures(sheet, target_scope.get("measures") or [])
        wanted_measures = {int(m) for m in target_scope.get("measures") or []}

    stats = db.compute_session_stats(session_id, note_index_filter)
    difficult = db.difficult_measures(session_id)
    if wanted_measures is not None:
        difficult = [d for d in difficult if d["measure"] in wanted_measures]

    stats["difficult_measures"] = difficult
    stats["sheet_id"] = session.get("sheet_id")
    stats["tempo"] = session.get("tempo")
    stats["instrument"] = session.get("instrument")
    stats["target_scope"] = target_scope  # None = full piece
    return stats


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

    if focus:
        top = difficult[0]
        steps.insert(0, f"Start with measure {top['measure']}, which had the most mistakes ({top['mistakes']}).")
    if missed:
        noun = "note was" if missed == 1 else "notes were"
        steps.append(f"{missed} {noun} not played at all; follow the score closely so no notes are skipped.")
    if stats.get("mistakes_count") == 0 and (stats.get("pitch_frames_count") or 0) > 0:
        steps.append("No pitch mistakes were logged within the +/-50-cent tolerance.")

    return {
        "summary": summary,
        "focus_measures": focus,
        "suggested_tempo": suggested,
        "steps": steps[:5],
        "encouragement": "Keep practicing in short, focused sessions.",
    }
