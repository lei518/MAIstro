from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, Field


class HealthResponse(BaseModel):
    status: str
    timestamp: str
    audio_state: dict[str, Any]


class NoteEvent(BaseModel):
    index: int
    name: str
    midi: Optional[int] = None
    frequency: Optional[float] = None
    start_quarter: float
    duration_quarter: float
    is_rest: bool = False
    measure: Optional[int] = None


class SheetUploadResponse(BaseModel):
    sheet_id: str
    filename: str
    notes_count: int
    duration_seconds: float
    difficulty_score: float
    difficulty_label: str = "Beginner"
    estimated_grade: str = "Grade 1–2"
    omr_disclaimer_required: bool = False
    difficulty_reasons: list[str] = Field(default_factory=list)
    difficulty_features: dict[str, Any] = Field(default_factory=dict)
    musicxml: str
    notes: list[dict[str, Any]] = Field(default_factory=list)
    timestamp: str
    # True when this upload matched an already-stored sheet by
    # content hash — OMR was skipped and this is the existing sheet.
    is_duplicate: bool = False
    # The instrument selected at upload time — files the sheet into
    # a folder (Flute / Clarinet / Alto Saxophone) in the library.
    instrument: str = "flute"


class SheetListItem(BaseModel):
    """Lightweight entry for the sheet library list."""

    sheet_id: str
    filename: str
    notes_count: int
    duration_seconds: float
    difficulty_score: float
    difficulty_label: str = "Beginner"
    instrument: str = "flute"
    uploaded_at: str


class RegisterInstrumentRequest(BaseModel):
    """Body for POST /sheet/{sheet_id}/register-instrument."""

    instrument: str = "flute"


class RegisterInstrumentResponse(BaseModel):
    sheet_id: str
    instrument: str
    newly_registered: bool = False


class RemoveInstrumentResponse(BaseModel):
    sheet_id: str
    instrument: str
    # False means nothing was actually removed — the sheet was
    # already not associated with this instrument. The frontend
    # should treat this as worth flagging, not a silent success.
    removed: bool
    # How many instrument folders this sheet still belongs to after
    # the removal — 0 means it no longer appears in the library at
    # all, though the sheet and any practice history are untouched.
    remaining_instrument_count: int


class SheetMetadataResponse(BaseModel):
    sheet_id: str
    filename: str
    notes_count: int
    duration_seconds: float
    difficulty_score: float
    uploaded_at: str
    notes: list[NoteEvent] = Field(default_factory=list)
    difficulty_label: str = "Beginner"
    estimated_grade: str = "Grade 1–2"
    omr_disclaimer_required: bool = False
    difficulty_reasons: list[str] = Field(default_factory=list)
    difficulty_features: dict[str, Any] = Field(default_factory=dict)
    instrument: str = "flute"


class StartSessionRequest(BaseModel):
    sheet_id: Optional[str] = None

    tempo: int = Field(
        default=120,
        ge=40,
        le=200,
    )

    enable_metronome: bool = True
    enable_feedback: bool = True

    # Instrument selected by the musician before uploading/practicing.
    #
    # flute:
    #   non-transposing
    #
    # clarinet:
    #   B♭ clarinet
    #
    # alto_saxophone:
    #   E♭ alto saxophone
    #
    # The backend uses this value to convert the written
    # MusicXML pitch into the concert-pitch target.
    instrument: Literal[
        "flute",
        "clarinet_bb",
        "alto_sax_eb",
    ] = "flute"

    # Targeted Practice scope, set when this session is re-practicing
    # a subset of the piece after a previous Practice Result.
    #
    # {
    #   "mode": "range" | "measures",
    #   "measures": [7, 12, 18],  # only present for "measures" mode
    #   "segments": [
    #     {"start_measure": 7, "end_measure": 7},
    #     {"start_measure": 12, "end_measure": 12},
    #     {"start_measure": 18, "end_measure": 18},
    #   ],
    # }
    #
    # `segments` is the maximal-contiguous-run grouping of whichever
    # measures were picked (a "range" is always one segment; a
    # manual pick of non-adjacent measures becomes one segment per
    # measure, adjacent picks merge into a single segment) — see
    # scoreTimeline.js resolvePracticeSegments on the frontend. The
    # WS session plays these back-to-back with no gap and jumps
    # straight from one to the next, skipping everything in between
    # (see practice_ws / resolve_targeted_elapsed).
    #
    # For "measures" mode, the follow-up stats are additionally
    # filtered down to exactly the picked `measures` — playing
    # through connecting notes within a merged segment doesn't count
    # for or against the score (see get_stats /
    # note_indices_for_measures).
    target_scope: Optional[dict[str, Any]] = None


class SessionStartResponse(BaseModel):
    session_id: str
    sheet_id: str
    config: dict[str, Any]
    started_at: str


class EndSessionResponse(BaseModel):
    session_id: str
    pitch_accuracy: float
    timing_drift_ms: float
    mistakes_count: int
    ended_at: str


class StatsResponse(BaseModel):
    session_id: str
    pitch_frames_count: int
    pitch_accuracy: float
    timing_drift_ms: float
    mistakes_count: int
    # Attempt tracking: notes_total is every non-rest note in scope (the whole sheet, or the
    # Targeted Practice measures re-scored); notes_missed is how many had NO sound at all
    # during their time window (see db.py's missed_notes); notes_attempted = total - missed.
    # notes_uncertain is how many were attempted but every reading was too low-confidence to
    # trust (see db.py's uncertain_notes) -- these are excluded from pitch_accuracy entirely
    # (neither correct nor wrong), unlike a missed note, which still counts against accuracy.
    # notes_correct = (total - uncertain) - missed - mistakes_count; pitch_accuracy =
    # notes_correct / (total - uncertain). A skipped (missed) note costs the same as a wrong
    # one rather than being silently excluded from the percentage; an uncertain note is
    # excluded from the percentage rather than silently counted as correct (see
    # compute_session_stats for both).
    notes_total: int = 0
    notes_missed: int = 0
    notes_attempted: int = 0
    notes_uncertain: int = 0
    # Instrumentation only (feedback-states follow-up item 4) -- does NOT affect
    # pitch_accuracy. Notes with SOME confident readings but fewer than STATS_MIN_FRAMES of
    # them still count as correct with no real evidence, same gap uncertain_notes closed for
    # the all-low-confidence case but deliberately did not extend to this one (see db.py's
    # insufficient_frame_notes). Whether this also needs closing is a call to make from real
    # session numbers, not a priori.
    notes_insufficient_frames: int = 0
    # Final verdict per note in scope (note_index -> 'wrong' | 'out_of_tune_high' |
    # 'out_of_tune_low' | 'correct' | 'missed' | 'uncertain'), the same verdicts behind
    # mistakes_count and pitch_accuracy (see db.py's note_verdicts). The frontend repaints
    # the score from it when a session finishes. Null in STATS_MODE=frame.
    note_verdicts: Optional[dict[int, str]] = None
    notes_correct: Optional[int] = None
    # Reported (pitch_accuracy) is a point estimate between two equally-defensible
    # treatments of an uncertain note, not a ground truth -- see compute_session_stats.
    # Both bounds share pitch_accuracy's own denominator philosophy (full notes_total, not
    # the reported figure's reduced scored_total), which is what makes them bounds ON the
    # reported figure rather than a ratio over a different population. Null wherever
    # pitch_accuracy itself falls back to the frame-level number (see compute_session_stats).
    pitch_accuracy_lower_bound: Optional[float] = None
    pitch_accuracy_upper_bound: Optional[float] = None
    started_at: str
    ended_at: Optional[str]
    recent_mistakes: list[dict[str, Any]] = Field(
        default_factory=list
    )
    difficult_measures: list[dict[str, Any]] = Field(
        default_factory=list
    )


class PitchFrame(BaseModel):
    timestamp: float
    frequency: float
    confidence: float


class FeedbackMessage(BaseModel):
    type: Literal[
        "pitch_error",
        "timing_error",
    ]
    note_index: int
    frequency_expected: float
    frequency_actual: float
    message: str
    timestamp: float

class CoachResponse(BaseModel):
    """AI Practice Coach plan for one session (see backend/coach.py).

    source is "ai" when the local LLM wrote the plan through MCP tool calls, or "rules" when
    the deterministic fallback was used (note explains why). tools_used lists the MCP tools
    that were called to build the plan, in order.
    """
    session_id: str
    source: str
    model: Optional[str] = None
    summary: str
    focus_measures: list[int]
    suggested_tempo: int
    steps: list[str]
    encouragement: str = ""
    tools_used: list[str] = []
    generated_at: str
    cached: bool = False
    note: Optional[str] = None
