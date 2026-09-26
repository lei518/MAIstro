"""MAIstro MCP server.

Exposes MAIstro's stored practice data (sheets, sessions, mistakes) to an
MCP client such as Claude Desktop, so a musician or teacher can ask an AI
assistant about their practice history after a session.

This server is READ-ONLY and runs beside the real-time practice loop; it is
never used for pitch detection or live feedback.

Transports (set MAISTRO_MCP_TRANSPORT):
  stdio            - default; the client launches this process on the same machine
  streamable-http  - network server at http://<host>:<port>/mcp (use on the Pi)
"""

import json
import os
from typing import Any

from mcp.server.fastmcp import FastMCP

from .db import Database, decode_notes_json

mcp = FastMCP(
    "MAIstro",
    instructions=(
        "Read-only access to a musician's MAIstro practice data. Call "
        "list_practice_sessions or list_sheets first to find IDs, then use the "
        "other tools for details. Accuracy values are fractions (0.82 = 82%): "
        "pitch_accuracy = notes_correct / notes_total, so skipped (missed) notes "
        "count against accuracy just like wrong notes. "
        "A pitch mistake means the played note was more than 50 cents from the "
        "expected note. Difficulty labels come from a rule-based classifier."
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
    return rows[: max(1, min(limit, 200))]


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
    """Return performance statistics and recent mistakes for one session."""
    if not db.get_session(session_id):
        return {"error": "session_not_found", "session_id": session_id}
    stats = db.compute_session_stats(session_id)
    stats["recent_mistakes"] = db.get_recent_mistakes(session_id, limit=20)
    return stats


@mcp.tool()
def get_difficult_measures(session_id: str) -> list[dict[str, Any]]:
    """Return measures ranked by number of pitch mistakes in one session."""
    return db.difficult_measures(session_id)


@mcp.tool()
def compare_sessions(session_ids: list[str]) -> list[dict[str, Any]]:
    """Compare accuracy, mistakes and hardest measures across several sessions (max 10)."""
    out: list[dict[str, Any]] = []
    for sid in session_ids[:10]:
        session = db.get_session(sid)
        if not session:
            out.append({"session_id": sid, "error": "session_not_found"})
            continue
        stats = db.compute_session_stats(sid)
        out.append({
            "session_id": sid,
            "started_at": session.get("started_at"),
            "tempo": session.get("tempo"),
            "pitch_accuracy": stats.get("pitch_accuracy"),
            "mistakes_count": stats.get("mistakes_count"),
            "difficult_measures": db.difficult_measures(sid)[:3],
        })
    return out


@mcp.tool()
def generate_practice_feedback(session_id: str) -> dict[str, Any]:
    """Rule-based practice recommendations for one session (same rules MAIstro uses)."""
    if not db.get_session(session_id):
        return {"error": "session_not_found", "session_id": session_id}
    stats = db.compute_session_stats(session_id)
    difficult = db.difficult_measures(session_id)
    accuracy_pct = stats["pitch_accuracy"] * 100
    advice: list[str] = []
    if accuracy_pct >= 90:
        advice.append("Pitch accuracy is strong. Increase tempo by 5 BPM only if the same accuracy is maintained twice in a row.")
    elif accuracy_pct >= 75:
        advice.append("Pitch accuracy is acceptable but still unstable. Repeat the most difficult measures at 10-15 BPM slower.")
    else:
        advice.append("Pitch accuracy needs focused slow practice. Reduce tempo by 20 BPM and isolate one difficult measure at a time.")
    if difficult:
        top = difficult[0]
        advice.append(f"Start with measure {top['measure']} because it has the highest mistake count ({top['mistakes']}).")
    if stats["mistakes_count"] == 0 and stats["pitch_frames_count"] > 0:
        advice.append("No pitch mistakes were logged within the configured +/-50-cent tolerance.")
    return {"session_id": session_id, "stats": stats, "difficult_measures": difficult[:5], "recommendations": advice}


# ---------------------------------------------------------------- resources

@mcp.resource("maistro://sheet/{sheet_id}/musicxml")
def sheet_musicxml(sheet_id: str) -> str:
    """MusicXML for one sheet."""
    sheet = db.get_sheet(sheet_id)
    return sheet["musicxml_data"] if sheet else ""


@mcp.resource("maistro://session/{session_id}/mistakes")
def session_mistakes(session_id: str) -> str:
    """Mistakes logged in one session, as JSON."""
    return json.dumps(db.get_recent_mistakes(session_id, limit=100), indent=2)


if __name__ == "__main__":
    mcp.run(transport=os.getenv("MAISTRO_MCP_TRANSPORT", "stdio"))