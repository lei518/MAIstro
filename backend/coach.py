"""AI Practice Coach.

After a practice session, MAIstro's backend acts as an MCP *client/host*:

  1. It connects to the MAIstro MCP server (maistro-mcp container, read-only).
  2. It gives a local LLM running in Ollama (on the laptop) the list of MCP tools.
  3. The LLM calls the tools it needs (session summary, difficult measures, earlier
     sessions of the same piece, ...) and the backend executes each call over MCP.
  4. The LLM writes a short practice plan as JSON, which is validated and shown on the
     Practice Result screen.

The coach never replaces the rule-based results (accuracy, mistakes, red notes). If Ollama
is not configured, unreachable, too slow, or returns an unusable plan, the deterministic
rule-based plan is returned instead, so the result screen always has a recommendation.
Successful AI plans are cached in SQLite so reopening a result does not call the LLM again.
"""
import asyncio
import json
import logging
import re
from typing import Any, Optional

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

from . import settings
from .db import decode_notes_json
from .practice_rules import MAX_TEMPO, MIN_TEMPO, progress_facts, rule_based_plan, scoped_session_stats
from .utils import utc_now_iso

log = logging.getLogger("maistro.coach")

# Tools the LLM may call. generate_practice_feedback is left out on purpose so the model
# reasons from the data instead of copying the rule-based text.
COACH_TOOLS = {
    "get_session_summary",
    "get_difficult_measures",
    "list_practice_sessions",
    "compare_sessions",
    "get_sheet_metadata",
}
MAX_TOOL_RESULT_CHARS = 3500

PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "focus_measures": {"type": "array", "items": {"type": "integer"}},
        "suggested_tempo": {"type": "integer"},
        "steps": {"type": "array", "items": {"type": "string"}},
        "encouragement": {"type": "string"},
    },
    "required": ["summary", "focus_measures", "suggested_tempo", "steps", "encouragement"],
}

SYSTEM_PROMPT = f"""You are MAIstro's practice coach for an instrumental musician.
You receive data about ONE practice session from MAIstro's tools, and you may call the tools
to get more (for example compare_sessions with earlier sessions of the same piece, or
get_difficult_measures to see which written notes are in each difficult measure).

What MAIstro is (describe only these features, never invent others):
- It shows the sheet music and marks each wrong note in red on the score while you play.
- It has a metronome (40 to 200 BPM) and can play a sample playback of the piece.
- After a session it shows accuracy and the most incorrect measures, and offers Targeted
  Practice of chosen measures or a range of measures.
- It does NOT give audio feedback, record the musician, or judge tone, rhythm or dynamics.

How to read the data:
- pitch_accuracy_percent counts skipped (missed) notes as errors, just like wrong notes.
- Wrong notes and missed notes are DIFFERENT problems; never merge them into one count.
  A wrong note (red on the score) is a pitch problem: fingering, intonation, reading the
  note. A missed note (grey on the score, nothing was heard) is a timing problem: a late
  entry, a breath in the wrong place, or losing your place. Give each its own advice.
- measures_skipped_repeatedly lists measures with missed notes in at least 2 of the last 3
  comparable sessions: a habit. If it is not empty, name those measures and suggest
  counting them slowly and playing through them at a lower tempo.
- A mistake (wrong note) means the note was played more than
  {settings.PITCH_WRONG_NOTE_CENTS:g} cents from its expected pitch (100 cents = one semitone),
  i.e. a different note; these are exactly the notes marked red on the score. A note
  {settings.PITCH_TOLERANCE_CENTS:g} to {settings.PITCH_WRONG_NOTE_CENTS:g} cents off is only
  out of tune (marked amber) and is NOT a mistake. cents_off above about 1200 (an octave)
  usually means the microphone heard noise or the note was played in the wrong octave.
- In recent mistakes, expected_note and played_note are concert pitch (what is heard);
  written_note is the name printed on the score. Use written_note when naming a note.
- practice_type tells you whether the whole piece or only selected measures were practiced.

Rules:
- Refer to music only by measure numbers and written note names (like F5). Never mention
  internal numbers such as note indices or session IDs.
- Say the musician improved or declined ONLY using the "Facts computed by MAIstro" block,
  and quote both percentages. If there is no previous session, do not talk about progress.
- Round every percentage to a whole number. Use only numbers that appear in the data.
- Choose 1 to 3 focus measures from the difficult measures.
- Plain, encouraging language for a musician. Be concrete: which measures, what tempo, how."""

FINAL_INSTRUCTION = """Now write the practice plan. Respond with JSON only, with these fields:
summary: 2 to 3 sentences about how the session went (and progress, if earlier sessions exist).
focus_measures: 1 to 3 measure numbers to practice next.
suggested_tempo: one BPM for practicing those measures.
steps: 3 to 5 short, concrete practice steps.
encouragement: one short sentence."""


# ------------------------------------------------------------------ cache

def ensure_table(db) -> None:
    with db.connect() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS ai_coach (
                session_id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                model TEXT,
                plan_json TEXT NOT NULL,
                tools_used TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )


def _load_cached(db, session_id: str) -> Optional[dict[str, Any]]:
    with db.connect() as conn:
        row = conn.execute(
            "SELECT source, model, plan_json, tools_used, created_at FROM ai_coach WHERE session_id = ?",
            (session_id,),
        ).fetchone()
    if not row:
        return None
    plan = json.loads(row["plan_json"])
    return {
        "session_id": session_id,
        "source": row["source"],
        "model": row["model"],
        "tools_used": json.loads(row["tools_used"]),
        "generated_at": row["created_at"],
        "cached": True,
        "note": None,
        **plan,
    }


def _save(db, session_id: str, result: dict[str, Any]) -> None:
    plan = {k: result[k] for k in ("summary", "focus_measures", "suggested_tempo", "steps", "encouragement")}
    with db.connect() as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO ai_coach (session_id, source, model, plan_json, tools_used, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (session_id, result["source"], result["model"], json.dumps(plan),
             json.dumps(result["tools_used"]), result["generated_at"]),
        )


# ------------------------------------------------------------------ MCP + Ollama

def _tool_result_text(result) -> str:
    parts = [getattr(item, "text", "") for item in (result.content or [])]
    text = "\n".join(p for p in parts if p)
    if len(text) > MAX_TOOL_RESULT_CHARS:
        text = text[:MAX_TOOL_RESULT_CHARS] + "\n...(truncated)"
    return text


def _to_ollama_tool(tool) -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": tool.name,
            "description": (tool.description or "").strip(),
            "parameters": tool.inputSchema or {"type": "object", "properties": {}},
        },
    }


async def _ollama_chat(client: httpx.AsyncClient, messages: list, tools=None, fmt=None) -> dict:
    body: dict[str, Any] = {
        "model": settings.OLLAMA_MODEL,
        "messages": messages,
        "stream": False,
        "keep_alive": "15m",
        "options": {"temperature": 0.3, "num_ctx": 8192},
    }
    if tools:
        body["tools"] = tools
    if fmt:
        body["format"] = fmt
    response = await client.post(f"{settings.OLLAMA_URL}/api/chat", json=body)
    response.raise_for_status()
    return response.json()["message"]


def _parse_arguments(raw) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            value = json.loads(raw)
            return value if isinstance(value, dict) else {}
        except json.JSONDecodeError:
            return {}
    return {}


async def _run_llm(
    session_id: str, sheet_id: Optional[str], facts: dict[str, Any], tools_used: list[str]
) -> dict[str, Any]:
    async with streamablehttp_client(settings.MCP_URL) as (read, write, _):
        async with ClientSession(read, write) as mcp:
            await mcp.initialize()
            listed = await mcp.list_tools()
            tools = [_to_ollama_tool(t) for t in listed.tools if t.name in COACH_TOOLS]
            tool_params = {
                t.name: set((t.inputSchema or {}).get("properties", {}))
                for t in listed.tools if t.name in COACH_TOOLS
            }

            async def call(name: str, args: dict[str, Any]) -> str:
                tools_used.append(name)
                return _tool_result_text(await mcp.call_tool(name, args))

            # Ground the model: always fetch this session and its history through MCP first.
            summary_text = await call("get_session_summary", {"session_id": session_id})
            history_text = await call(
                "list_practice_sessions", {"sheet_id": sheet_id, "limit": 5} if sheet_id else {"limit": 5}
            )

            messages: list[dict[str, Any]] = [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": (
                    f"The musician just finished practice session {session_id}.\n\n"
                    f"Facts computed by MAIstro (trust these over anything else):\n"
                    f"{json.dumps(facts, indent=2)}\n\n"
                    f"get_session_summary result:\n{summary_text}\n\n"
                    f"Recent sessions of the same piece (list_practice_sessions):\n{history_text}\n\n"
                    "Call more tools if you need them, then say when you are ready."
                )},
            ]

            async with httpx.AsyncClient(timeout=settings.COACH_TIMEOUT_SECONDS) as client:
                for _ in range(max(0, settings.COACH_MAX_TOOL_ROUNDS)):
                    message = await _ollama_chat(client, messages, tools=tools)
                    calls = message.get("tool_calls") or []
                    messages.append({
                        "role": "assistant",
                        "content": message.get("content") or "",
                        **({"tool_calls": calls} if calls else {}),
                    })
                    if not calls:
                        break
                    for tool_call in calls[:4]:
                        function = tool_call.get("function") or {}
                        name = function.get("name", "")
                        args = _parse_arguments(function.get("arguments"))
                        if name not in COACH_TOOLS:
                            content = json.dumps({"error": f"unknown tool {name}"})
                        else:
                            args = {k: v for k, v in args.items() if k in tool_params[name]}
                            if "session_id" in tool_params[name] and not args.get("session_id"):
                                args["session_id"] = session_id
                            if name == "get_sheet_metadata":
                                args["include_notes"] = False  # full note list is too large
                            try:
                                content = await call(name, args)
                            except Exception as exc:  # a bad call should not end the coach
                                content = json.dumps({"error": str(exc)})
                        messages.append({"role": "tool", "tool_name": name, "content": content})

                messages.append({"role": "user", "content": FINAL_INSTRUCTION})
                final = await _ollama_chat(client, messages, fmt=PLAN_SCHEMA)

    return json.loads(final.get("content") or "{}")


# ------------------------------------------------------------------ validation

def _total_measures(db, sheet_id: Optional[str]) -> int:
    if not sheet_id:
        return 0
    sheet = db.get_sheet(sheet_id)
    measures = [n.get("measure") for n in decode_notes_json(sheet) if isinstance(n.get("measure"), int)]
    return max(measures, default=0)


_INVALID_STEP = re.compile(
    r"audio feedback|record(ing)? yourself|recording of|\bnotes? (index|#)?\s*\d{2,}\b|session id",
    re.IGNORECASE,
)
_LONG_PERCENT = re.compile(r"(\d+)\.\d+\s*%")


def _tidy(text: str) -> str:
    """Trim and round any percentage the model wrote with decimals (91.67% -> 92%)."""
    text = text.strip()
    return _LONG_PERCENT.sub(lambda m: f"{round(float(m.group(0)[:-1].strip()))}%", text)


def _validate(plan: dict[str, Any], stats: dict[str, Any], total_measures: int) -> Optional[dict[str, Any]]:
    summary = _tidy(str(plan.get("summary") or ""))
    steps = [_tidy(str(s)) for s in (plan.get("steps") or []) if str(s).strip()]
    # Drop steps that describe features MAIstro does not have or cite internal numbers.
    steps = [s for s in steps if not _INVALID_STEP.search(s)]
    if not summary or not steps:
        return None

    focus: list[int] = []
    for value in plan.get("focus_measures") or []:
        try:
            measure = int(value)
        except (TypeError, ValueError):
            continue
        if (total_measures == 0 or 1 <= measure <= total_measures) and measure not in focus:
            focus.append(measure)
    if not focus:  # fall back to the measured difficult measures
        focus = [d["measure"] for d in (stats.get("difficult_measures") or [])[:3]]

    # A tempo outside the metronome range means the model got it wrong: use the rule-based
    # tempo instead of clamping (clamping 350 to 200 would tell a struggling player to speed up).
    try:
        tempo = int(round(float(plan.get("suggested_tempo"))))
    except (TypeError, ValueError):
        tempo = None
    if tempo is None or not (MIN_TEMPO <= tempo <= MAX_TEMPO):
        tempo = rule_based_plan(stats)["suggested_tempo"]

    return {
        "summary": summary[:600],
        "focus_measures": sorted(focus[:3]),
        "suggested_tempo": tempo,
        "steps": [s[:300] for s in steps[:5]],
        "encouragement": str(plan.get("encouragement") or "").strip()[:200],
    }


def _describe_error(exc: BaseException) -> str:
    """Readable reason for the fallback note (unwraps the MCP client's exception groups)."""
    while isinstance(exc, BaseExceptionGroup) and exc.exceptions:
        exc = exc.exceptions[0]
    if isinstance(exc, asyncio.TimeoutError):
        return f"no answer within {settings.COACH_TIMEOUT_SECONDS:.0f} s"
    if isinstance(exc, httpx.ConnectError):
        url = str(exc.request.url) if exc.request else ""
        if "/mcp" in url:
            return f"cannot reach the MCP server at {settings.MCP_URL}"
        return f"cannot reach Ollama at {settings.OLLAMA_URL}"
    if isinstance(exc, httpx.HTTPStatusError):
        detail = exc.response.text[:120]
        return f"Ollama returned HTTP {exc.response.status_code}: {detail}"
    if isinstance(exc, json.JSONDecodeError):
        return "the model did not return valid JSON"
    return str(exc) or type(exc).__name__


# ------------------------------------------------------------------ entry point

_inflight: dict[str, asyncio.Task] = {}


async def get_coach_plan(db, session_id: str, refresh: bool = False) -> Optional[dict[str, Any]]:
    """Return the practice plan for a session (cached AI plan, new AI plan, or rule-based)."""
    if not refresh:
        cached = _load_cached(db, session_id)
        if cached:
            return cached

    task = _inflight.get(session_id)
    if task is None:
        task = asyncio.create_task(_generate(db, session_id))
        _inflight[session_id] = task
        task.add_done_callback(lambda _t: _inflight.pop(session_id, None))
    return await asyncio.shield(task)


async def _generate(db, session_id: str) -> Optional[dict[str, Any]]:
    stats = scoped_session_stats(db, session_id)
    if stats is None:
        return None

    base = {"session_id": session_id, "generated_at": utc_now_iso(), "cached": False}
    tools_used: list[str] = []

    if not (settings.COACH_ENABLED and settings.OLLAMA_URL):
        return {**base, "source": "rules", "model": None, "tools_used": [],
                "note": "AI coach is not configured (MAISTRO_OLLAMA_URL is empty).",
                **rule_based_plan(stats)}

    try:
        raw = await asyncio.wait_for(
            _run_llm(session_id, stats.get("sheet_id"), progress_facts(db, session_id, stats), tools_used),
            timeout=settings.COACH_TIMEOUT_SECONDS,
        )
        plan = _validate(raw, stats, _total_measures(db, stats.get("sheet_id")))
        if plan is None:
            raise ValueError("the model returned an incomplete plan")
    except Exception as exc:
        reason = _describe_error(exc)
        log.warning("AI coach fell back to rules for %s: %s", session_id, reason)
        return {**base, "source": "rules", "model": None, "tools_used": tools_used,
                "note": f"AI coach unavailable ({reason[:160]}); showing the rule-based plan.",
                **rule_based_plan(stats)}

    result = {**base, "source": "ai", "model": settings.OLLAMA_MODEL,
              "tools_used": tools_used, "note": None, **plan}
    _save(db, session_id, result)
    return result
