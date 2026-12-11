"""MAIstro MCP server.

Exposes MAIstro's stored practice data (sheets, sessions, mistakes) through the Model
Context Protocol. Its main user is MAIstro's own AI Practice Coach (backend/coach.py):
after a session, the backend connects to this server as an MCP client and lets a local
LLM (Ollama) call these tools to write a practice plan. Any other MCP client, such as
Claude Desktop or MCP Inspector, can connect to the same server.

This server is READ-ONLY and runs beside the real-time practice loop; it is never used
for pitch detection or live feedback.

Transports (set MAISTRO_MCP_TRANSPORT):
  stdio            - default; the client launches this process on the same machine
  streamable-http  - network server at http://<host>:<port>/mcp (used in docker-compose)
"""

import json
import os
from typing import Any

from mcp.server.fastmcp import FastMCP

from . import settings
from .db import Database, decode_notes_json, wrong_note_indices
from .practice_rules import (
    readable_difficult_measures,
    readable_session,
    rule_based_plan,
    scoped_session_stats,
)

mcp = FastMCP(
    "MAIstro",
    instructions=(
        "Read-only access to a musician's MAIstro practice data. Call "
        "list_practice_sessions or list_sheets first to find IDs, then use the "
        "other tools for details. pitch_accuracy_percent = notes_correct / notes_total, "
        "so skipped (missed) notes count against accuracy just like wrong notes. "
        f"A mistake (wrong note) means the note was played more than "
        f"{settings.PITCH_WRONG_NOTE_CENTS:g} cents from its expected pitch, the same notes "
        f"MAIstro marks red on the score; a note {settings.PITCH_TOLERANCE_CENTS:g} to "
        f"{settings.PITCH_WRONG_NOTE_CENTS:g} cents off is only out of tune and is not a "
        "mistake. Difficulty labels come from a rule-based classifier."
    ),
    host=os.getenv("MAISTRO_MCP_HOST", "0.0.0.0"),
    port=int(os.getenv("MAISTRO_MCP_PORT", "8001")),
)
db = Database()


# ---------------------------------------------------------------- discovery

@mcp.tool()
def list_sheets(limit: int = 50) -> list[dict[str, Any]]:
    """List uploaded sheet music (newest first) with difficulty and instrument."""
    return db.list_sheets(limit=max(1, min(limit, 200)))


@mcp.tool()
def list_practice_sessions(sheet_id: str | None = None, limit: int = 20) -> list[dict[str, Any]]:
    """List finished practice sessions (newest first).

    Optionally filter by sheet_id. Each row has session_id, piece filename,
    instrument, tempo, start/end time, pitch accuracy and mistake count.
    """
    rows = db.get_practice_history()
    if sheet_id:
        rows = [r for r in rows if r.get("sheet_id") == sheet_id]
    rows = rows[: max(1, min(limit, 200))]
    for row in rows:
        row["pitch_accuracy_percent"] = int(round((row.get("pitch_accuracy") or 0) * 100))
        row.pop("pitch_accuracy", None)
    return rows


# ------------------------------------------------------------------ details

@mcp.tool()
def get_sheet_metadata(sheet_id: str, include_notes: bool = False) -> dict[str, Any]:
    """Return metadata for one sheet. Set include_notes=True for every note event (large)."""
    sheet = db.get_sheet(sheet_id)
    if not sheet:
        return {"error": "sheet_not_found", "sheet_id": sheet_id}
    result = {
        "sheet_id": sheet["sheet_id"],
        "filename": sheet["filename"],
        "notes_count": sheet["notes_count"],
        "duration_seconds": sheet["duration_seconds"],
        "difficulty_score": sheet["difficulty_score"],
        "difficulty_label": sheet.get("difficulty_label"),
        "uploaded_at": sheet["uploaded_at"],
    }
    if include_notes:
        result["notes"] = decode_notes_json(sheet)
    return result


@mcp.tool()
def get_session_summary(session_id: str) -> dict[str, Any]:
    """Return one session's results, scoped exactly like MAIstro's Practice Result screen.

    Includes pitch_accuracy_percent, mistakes, notes total/missed/attempted/correct, tempo,
    instrument, the Targeted Practice scope (null = full piece), the difficult measures
    (with the written note names in each), and recent mistakes (measure, written note,
    cents off, sharp or flat).
    """
    stats = scoped_session_stats(db, session_id)
    if stats is None:
        return {"error": "session_not_found", "session_id": session_id}
    mistakes = db.get_recent_mistakes(session_id, limit=12, note_indices=wrong_note_indices(stats))
    return readable_session(db, stats, mistakes)


@mcp.tool()
def get_difficult_measures(session_id: str) -> list[dict[str, Any]]:
    """Return measures ranked by number of wrong notes (pitch mistakes) in one session.

    Each item has measure, mistakes (wrong notes), missed (notes not played at all in that
    measure, a timing problem rather than a pitch one), avg_cents_off (how far off pitch on average; 100 cents =
    one semitone) and notes_in_measure (written note names as printed on the score).
    """
    stats = scoped_session_stats(db, session_id)
    if stats is None:
        return []
    return readable_difficult_measures(db, stats.get("sheet_id"), stats["difficult_measures"])


@mcp.tool()
def compare_sessions(session_ids: list[str]) -> list[dict[str, Any]]:
    """Compare accuracy, mistakes, missed notes and hardest measures across sessions (max 10)."""
    out: list[dict[str, Any]] = []
    for sid in session_ids[:10]:
        stats = scoped_session_stats(db, sid)
        if stats is None:
            out.append({"session_id": sid, "error": "session_not_found"})
            continue
        out.append({
            "session_id": sid,
            "started_at": stats.get("started_at"),
            "tempo": stats.get("tempo"),
            "pitch_accuracy_percent": int(round((stats.get("pitch_accuracy") or 0) * 100)),
            "mistakes_count": stats.get("mistakes_count"),
            "notes_missed": stats.get("notes_missed"),
            "target_scope": stats.get("target_scope"),
            "difficult_measures": [
                {"measure": d["measure"], "mistakes": d["mistakes"]}
                for d in stats["difficult_measures"][:3]
            ],
        })
    return out


@mcp.tool()
def generate_practice_feedback(session_id: str) -> dict[str, Any]:
    """Rule-based practice plan for one session (the same rules MAIstro uses as a fallback)."""
    stats = scoped_session_stats(db, session_id)
    if stats is None:
        return {"error": "session_not_found", "session_id": session_id}
    return {"session_id": session_id, **rule_based_plan(stats)}


# ---------------------------------------------------------------- resources

@mcp.resource("maistro://sheet/{sheet_id}/musicxml")
def sheet_musicxml(sheet_id: str) -> str:
    """MusicXML for one sheet."""
    sheet = db.get_sheet(sheet_id)
    return sheet["musicxml_data"] if sheet else ""


@mcp.resource("maistro://session/{session_id}/mistakes")
def session_mistakes(session_id: str) -> str:
    """Mistakes logged in one session, as JSON (only notes counted as wrong)."""
    stats = scoped_session_stats(db, session_id)
    if stats is None:
        return "[]"
    mistakes = db.get_recent_mistakes(session_id, limit=100, note_indices=wrong_note_indices(stats))
    return json.dumps(mistakes, indent=2)


if __name__ == "__main__":
    mcp.run(transport=os.getenv("MAISTRO_MCP_TRANSPORT", "stdio"))
