from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from uuid import uuid4

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from . import settings
from .audio import AudioStreamer
from .db import Database, decode_notes_json
from .model import (
    AudiverisOMR,
    MusicXMLAnalyzer,
    PitchEstimator,
    expected_note_at_elapsed,
    measure_time_bounds,
    resolve_targeted_elapsed,
)
from .schemas import (
    EndSessionResponse,
    HealthResponse,
    RegisterInstrumentRequest,
    RegisterInstrumentResponse,
    RemoveInstrumentResponse,
    SessionStartResponse,
    SheetListItem,
    SheetMetadataResponse,
    SheetUploadResponse,
    StartSessionRequest,
    StatsResponse,
)
from .utils import (
    cents_difference,
    frequency_to_note_name,
    utc_now_iso,
)


app = FastAPI(title="MAIstro API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ALLOW_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


db = Database()
pitch_estimator = PitchEstimator()
audio_streamer = AudioStreamer()
omr = AudiverisOMR()
analyzer = MusicXMLAnalyzer()


ALLOWED_EXTENSIONS = {".png", ".jpg", ".jpeg"}


# ============================================================
# INSTRUMENT / TRANSPOSITION CONFIGURATION
# ============================================================

# Semitone relationship between the written note and the
# sounding concert pitch.
#
# Example:
# Clarinet in Bb:
# Written C -> Concert Bb = -2 semitones
#
# Alto Saxophone in Eb:
# Written C -> Concert Eb = -9 semitones
#
# Flute:
# Written C -> Concert C = 0 semitones

INSTRUMENT_TRANSPOSE_SEMITONES = {
    "flute": 0,
    "clarinet_bb": -2,
    "alto_sax_eb": -9,
}


INSTRUMENT_LABELS = {
    "flute": "Flute",
    "clarinet_bb": "Clarinet in B♭",
    "alto_sax_eb": "Alto Saxophone in E♭",
}


def normalize_instrument(instrument: str | None) -> str:
    """
    Normalize and validate the instrument identifier received
    from the frontend.
    """

    value = str(instrument or "").strip().lower()

    aliases = {
        "flute": "flute",
        "clarinet": "clarinet_bb",
        "clarinet_bb": "clarinet_bb",
        "clarinet-bb": "clarinet_bb",
        "clarinet in bb": "clarinet_bb",
        "clarinet in b♭": "clarinet_bb",
        "alto_sax": "alto_sax_eb",
        "alto_sax_eb": "alto_sax_eb",
        "alto-sax-ebb": "alto_sax_eb",
        "alto sax": "alto_sax_eb",
        "alto saxophone": "alto_sax_eb",
        "alto saxophone in eb": "alto_sax_eb",
        "alto saxophone in e♭": "alto_sax_eb",
    }

    normalized = aliases.get(value)

    if normalized is None:
        raise HTTPException(
            status_code=400,
            detail=(
                "Invalid instrument. Choose Flute, Clarinet in B♭, "
                "or Alto Saxophone in E♭."
            ),
        )

    return normalized


def transpose_frequency(
    frequency: float | None,
    instrument: str,
) -> float | None:
    """
    Convert a written-note frequency into its expected
    concert/sounding frequency for the selected instrument.
    """

    if frequency is None:
        return None

    semitones = INSTRUMENT_TRANSPOSE_SEMITONES.get(instrument, 0)

    return float(
        frequency * (2.0 ** (semitones / 12.0))
    )


def transpose_note_name(
    frequency: float | None,
    instrument: str,
) -> str | None:
    """
    Get the concert-pitch note name corresponding to the
    written note frequency.
    """

    concert_frequency = transpose_frequency(
        frequency,
        instrument,
    )

    if concert_frequency is None:
        return None

    return frequency_to_note_name(concert_frequency)


# ============================================================
# ERROR HANDLER
# ============================================================

@app.exception_handler(RuntimeError)
async def runtime_error_handler(_, exc: RuntimeError):
    return JSONResponse(
        status_code=500,
        content={
            "detail": {
                "message": str(exc),
            }
        },
    )


# ============================================================
# HEALTH
# ============================================================

@app.get("/health", response_model=HealthResponse)
def health() -> HealthResponse:
    audio_state = audio_streamer.state()
    audio_state.update(
        pitch_estimator.audio_state()
    )

    return HealthResponse(
        status="ok",
        timestamp=utc_now_iso(),
        audio_state=audio_state,
    )


# ============================================================
# SHEET UPLOAD / OMR
# ============================================================

@app.post(
    "/upload-sheet",
    response_model=SheetUploadResponse,
)
async def upload_sheet(
    file: UploadFile = File(...),
    instrument: str = Form("flute"),
) -> SheetUploadResponse:

    # Files the sheet into a library folder (Flute / Clarinet /
    # Alto Saxophone). Reuses the same validation as /session/start
    # so an unrecognized value fails the same way in both places.
    normalized_instrument = normalize_instrument(instrument)

    filename = file.filename or "sheet.png"
    ext = Path(filename).suffix.lower()

    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail="Invalid file format. Upload PNG or JPG only.",
        )

    data = await file.read()

    if len(data) > settings.MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail="File exceeds 10 MB upload limit.",
        )

    if len(data) == 0:
        raise HTTPException(
            status_code=400,
            detail="Uploaded file is empty.",
        )

    # --------------------------------------------------------
    # Duplicate detection
    #
    # Hash the raw file bytes and check whether this exact sheet
    # has already been uploaded. If so, skip OMR (the slow step)
    # entirely and hand back the existing sheet — no duplicate
    # row, no reprocessing wait. Re-running analyzer.analyze() on
    # the already-recognized MusicXML is cheap (pure parsing, not
    # image recognition), so the response still carries the full
    # difficulty detail rather than just cached summary fields.
    # --------------------------------------------------------

    content_hash = hashlib.sha256(data).hexdigest()

    existing_sheet = db.get_sheet_by_hash(content_hash)

    if existing_sheet:
        existing_analysis = analyzer.analyze(
            existing_sheet["musicxml_data"]
        )

        # Record this (sheet, instrument) pairing even on a
        # duplicate hit — re-uploading a known sheet under a
        # different instrument means it should now also show up in
        # that instrument's library folder, not just the one it
        # was originally filed under.
        db.register_sheet_instrument(
            existing_sheet["sheet_id"],
            normalized_instrument,
            utc_now_iso(),
        )

        return SheetUploadResponse(
            sheet_id=existing_sheet["sheet_id"],
            filename=existing_sheet["filename"],
            notes_count=existing_sheet["notes_count"],
            duration_seconds=existing_sheet["duration_seconds"],
            difficulty_score=existing_sheet["difficulty_score"],
            difficulty_label=existing_analysis.get(
                "difficulty_label",
                existing_sheet.get("difficulty_label", "Beginner"),
            ),
            estimated_grade=existing_analysis.get(
                "estimated_grade",
                "Grade 1–2",
            ),
            omr_disclaimer_required=existing_analysis.get(
                "omr_disclaimer_required",
                False,
            ),
            difficulty_reasons=existing_analysis.get(
                "difficulty_reasons",
                [],
            ),
            difficulty_features=existing_analysis.get(
                "difficulty_features",
                {},
            ),
            musicxml=existing_sheet["musicxml_data"],
            notes=existing_analysis["notes"],
            timestamp=existing_sheet["uploaded_at"],
            is_duplicate=True,
            # This request's instrument, not necessarily the one
            # the sheet was originally uploaded under.
            instrument=normalized_instrument,
        )

    sheet_id = str(uuid4())

    safe_name = f"{sheet_id}{ext}"

    image_path = settings.UPLOAD_DIR / safe_name
    image_path.write_bytes(data)

    musicxml = await omr.transcribe(image_path)

    if (
        "<score-partwise" not in musicxml
        and "<score-timewise" not in musicxml
    ):
        raise RuntimeError(
            "Audiveris returned data, but it does not look like valid MusicXML."
        )

    analysis = analyzer.analyze(musicxml)

    uploaded_at = utc_now_iso()

    db.insert_sheet(
        {
            "sheet_id": sheet_id,
            "filename": filename,
            "notes_count": analysis["notes_count"],
            "duration_seconds": analysis["duration_seconds"],
            "difficulty_score": analysis["difficulty_score"],
            "difficulty_label": analysis.get(
                "difficulty_label", "Beginner"
            ),
            "instrument": normalized_instrument,
            "content_hash": content_hash,
            "musicxml_data": musicxml,
            "notes_json": analysis["notes_json"],
            "uploaded_at": uploaded_at,
        }
    )

    db.register_sheet_instrument(
        sheet_id, normalized_instrument, uploaded_at
    )

    (
        settings.SHEET_DIR / f"{sheet_id}.musicxml"
    ).write_text(
        musicxml,
        encoding="utf-8",
    )

    return SheetUploadResponse(
        sheet_id=sheet_id,
        filename=filename,
        notes_count=analysis["notes_count"],
        duration_seconds=analysis["duration_seconds"],
        difficulty_score=analysis["difficulty_score"],
        difficulty_label=analysis.get(
            "difficulty_label",
            "Beginner",
        ),
        estimated_grade=analysis.get(
            "estimated_grade",
            "Grade 1–2",
        ),
        omr_disclaimer_required=analysis.get(
            "omr_disclaimer_required",
            False,
        ),
        difficulty_reasons=analysis.get(
            "difficulty_reasons",
            [],
        ),
        difficulty_features=analysis.get(
            "difficulty_features",
            {},
        ),
        musicxml=musicxml,
        notes=analysis["notes"],
        timestamp=uploaded_at,
        is_duplicate=False,
        instrument=normalized_instrument,
    )


# ============================================================
# SHEET RETRIEVAL
# ============================================================

@app.get(
    "/sheet/{sheet_id}",
    response_model=SheetMetadataResponse,
)
def get_sheet(
    sheet_id: str,
) -> SheetMetadataResponse:

    sheet = db.get_sheet(sheet_id)

    if not sheet:
        raise HTTPException(
            status_code=404,
            detail="Sheet not found",
        )

    analysis = analyzer.analyze(sheet["musicxml_data"])

    return SheetMetadataResponse(
        sheet_id=sheet["sheet_id"],
        filename=sheet["filename"],
        notes_count=sheet["notes_count"],
        duration_seconds=sheet["duration_seconds"],
        difficulty_score=sheet["difficulty_score"],
        uploaded_at=sheet["uploaded_at"],
        notes=decode_notes_json(sheet),
        difficulty_label=analysis.get(
            "difficulty_label",
            sheet.get("difficulty_label", "Beginner"),
        ),
        estimated_grade=analysis.get(
            "estimated_grade",
            "Grade 1–2",
        ),
        omr_disclaimer_required=analysis.get(
            "omr_disclaimer_required",
            False,
        ),
        difficulty_reasons=analysis.get(
            "difficulty_reasons",
            [],
        ),
        difficulty_features=analysis.get(
            "difficulty_features",
            {},
        ),
        instrument=sheet.get("instrument", "flute"),
    )


@app.post(
    "/sheet/{sheet_id}/register-instrument",
    response_model=RegisterInstrumentResponse,
)
def register_sheet_instrument(
    sheet_id: str,
    payload: RegisterInstrumentRequest,
) -> RegisterInstrumentResponse:
    """
    Records that a sheet has been selected for practice with a
    given instrument. Selecting a sheet from the library (rather
    than uploading it) never went through /upload-sheet, so without
    this the association was never recorded — the sheet would only
    ever show up in whichever instrument's folder it happened to be
    uploaded under first, even if it's since been used with others.
    """

    sheet = db.get_sheet(sheet_id)

    if not sheet:
        raise HTTPException(
            status_code=404,
            detail="Sheet not found",
        )

    normalized_instrument = normalize_instrument(
        payload.instrument
    )

    was_new = db.register_sheet_instrument(
        sheet_id, normalized_instrument, utc_now_iso()
    )

    return RegisterInstrumentResponse(
        sheet_id=sheet_id,
        instrument=normalized_instrument,
        newly_registered=was_new,
    )


@app.delete(
    "/sheet/{sheet_id}/instrument/{instrument}",
    response_model=RemoveInstrumentResponse,
)
def remove_sheet_instrument(
    sheet_id: str,
    instrument: str,
) -> RemoveInstrumentResponse:
    """
    Un-files a sheet from one instrument's library folder. Only
    touches the sheet_instruments join table — never the sheet
    itself or any practice sessions against it, so this can't fail
    on a foreign key and can't lose practice history. If this was
    the sheet's last instrument association, it simply stops
    appearing in the library; nothing about the sheet is deleted.
    """

    sheet = db.get_sheet(sheet_id)

    if not sheet:
        raise HTTPException(
            status_code=404,
            detail="Sheet not found",
        )

    normalized_instrument = normalize_instrument(instrument)

    removed, remaining = db.remove_sheet_instrument(
        sheet_id, normalized_instrument
    )

    print(
        f"[remove-instrument] sheet_id={sheet_id} "
        f"instrument={normalized_instrument} "
        f"removed={removed} remaining={remaining}"
    )

    return RemoveInstrumentResponse(
        sheet_id=sheet_id,
        instrument=normalized_instrument,
        removed=removed,
        remaining_instrument_count=remaining,
    )


@app.get("/sheet/{sheet_id}/musicxml")
def get_sheet_musicxml(
    sheet_id: str,
) -> dict:

    sheet = db.get_sheet(sheet_id)

    if not sheet:
        raise HTTPException(
            status_code=404,
            detail="Sheet not found",
        )

    return {
        "sheet_id": sheet_id,
        "musicxml": sheet["musicxml_data"],
    }


# ============================================================
# SHEET LIBRARY
# ============================================================

@app.get(
    "/sheets",
    response_model=list[SheetListItem],
)
def list_sheets() -> list[SheetListItem]:
    """
    Lightweight list of previously uploaded sheets, so the
    musician can reuse a file instead of uploading it again.
    """

    return [
        SheetListItem(**row)
        for row in db.list_sheets()
    ]


# ============================================================
# START PRACTICE SESSION
# ============================================================

@app.post(
    "/session/start",
    response_model=SessionStartResponse,
)
def start_session(
    payload: StartSessionRequest,
) -> SessionStartResponse:

    sheet = (
        db.get_sheet(payload.sheet_id)
        if payload.sheet_id
        else db.get_latest_sheet()
    )

    if not sheet:
        raise HTTPException(
            status_code=400,
            detail=(
                "Upload a sheet first, "
                "or provide a valid sheet_id."
            ),
        )

    # --------------------------------------------------------
    # Validate selected instrument
    # --------------------------------------------------------

    instrument = normalize_instrument(
        getattr(payload, "instrument", None)
    )

    session_id = str(uuid4())
    started_at = utc_now_iso()

    instrument_label = INSTRUMENT_LABELS[instrument]

    config = {
        "tempo": payload.tempo,
        "enable_metronome": payload.enable_metronome,
        "enable_feedback": payload.enable_feedback,
        "instrument": instrument,
        "instrument_label": instrument_label,
        "transposition_semitones": INSTRUMENT_TRANSPOSE_SEMITONES[
            instrument
        ],
    }

    # --------------------------------------------------------
    # Save session
    # --------------------------------------------------------

    db.create_session(
        {
            "session_id": session_id,
            "sheet_id": sheet["sheet_id"],
            "tempo": payload.tempo,
            "enable_metronome": (
                1 if payload.enable_metronome else 0
            ),
            "enable_feedback": (
                1 if payload.enable_feedback else 0
            ),
            "instrument": instrument,
            "transposition_semitones": INSTRUMENT_TRANSPOSE_SEMITONES[
                instrument
            ],
            "target_scope": payload.target_scope,
            "started_at": started_at,
        }
    )

    return SessionStartResponse(
        session_id=session_id,
        sheet_id=sheet["sheet_id"],
        config=config,
        started_at=started_at,
    )


# ============================================================
# END PRACTICE SESSION
# ============================================================

@app.post(
    "/session/{session_id}/end",
    response_model=EndSessionResponse,
)
def end_session(
    session_id: str,
) -> EndSessionResponse:

    session = db.get_session(session_id)

    if not session:
        raise HTTPException(
            status_code=404,
            detail="Session not found",
        )

    stats = db.finish_session(session_id)

    return EndSessionResponse(
        session_id=session_id,
        pitch_accuracy=stats["pitch_accuracy"],
        timing_drift_ms=stats["timing_drift_ms"],
        mistakes_count=stats["mistakes_count"],
        ended_at=stats["ended_at"],
    )


# ============================================================
# SESSION STATISTICS
# ============================================================

@app.get(
    "/stats/{session_id}",
    response_model=StatsResponse,
)
def get_stats(
    session_id: str,
) -> StatsResponse:

    session = db.get_session(session_id)

    if not session:
        raise HTTPException(
            status_code=404,
            detail="Session not found",
        )

    # --------------------------------------------------------
    # Targeted Practice: a "measures" scope means this session
    # played the full piece but should only be judged on those
    # discrete measures. A "range" scope needs no filter here —
    # the WS loop already only ever recorded frames within that
    # range, so the raw session data is naturally already scoped.
    # --------------------------------------------------------

    target_scope = db.get_target_scope(session)
    note_index_filter = None

    if target_scope and target_scope.get("mode") == "measures":
        sheet = db.get_sheet(session["sheet_id"])

        note_index_filter = db.note_indices_for_measures(
            sheet,
            target_scope.get("measures") or [],
        )

    stats = db.compute_session_stats(
        session_id,
        note_index_filter,
    )

    stats["recent_mistakes"] = (
        db.get_recent_mistakes(session_id)
    )

    difficult = db.difficult_measures(session_id)

    if target_scope and target_scope.get("mode") == "measures":
        wanted_measures = {
            int(m) for m in target_scope.get("measures") or []
        }

        difficult = [
            item
            for item in difficult
            if item["measure"] in wanted_measures
        ]

    stats["difficult_measures"] = difficult

    return StatsResponse(**stats)


# ============================================================
# PRACTICE HISTORY
# ============================================================

@app.get("/practice-history")
def get_practice_history():
    history = db.get_practice_history()

    for entry in history:
        entry["instrument_label"] = INSTRUMENT_LABELS.get(
            entry.get("instrument"),
            entry.get("instrument"),
        )

    return history


# ============================================================
# PITCH COMPARISON
# ============================================================

def _build_pitch_messages(
    session: dict,
    notes: list[dict],
    elapsed: float,
    frequency: float,
    confidence: float,
) -> list[dict]:

    tempo = int(
        session.get("tempo") or 120
    )

    # --------------------------------------------------------
    # Determine selected instrument
    # --------------------------------------------------------

    instrument = normalize_instrument(
        session.get("instrument")
    )

    instrument_label = INSTRUMENT_LABELS[
        instrument
    ]

    # --------------------------------------------------------
    # Get current WRITTEN note from the score
    # --------------------------------------------------------

    expected = expected_note_at_elapsed(
        notes,
        elapsed,
        tempo,
    )

    written_freq = (
        expected.get("frequency")
        if expected
        else None
    )

    written_note = (
        expected.get("name")
        if expected
        else None
    )

    note_index = (
        expected.get("index")
        if expected
        else None
    )

    # --------------------------------------------------------
    # Convert written pitch to concert pitch
    # --------------------------------------------------------

    expected_freq = transpose_frequency(
        written_freq,
        instrument,
    )

    expected_concert_note = transpose_note_name(
        written_freq,
        instrument,
    )

    # --------------------------------------------------------
    # Compare detected microphone pitch against
    # concert/sounding pitch.
    # --------------------------------------------------------

    cent_diff = cents_difference(
        frequency,
        expected_freq,
    ) if expected_freq else None

    # --------------------------------------------------------
    # Save pitch frame
    # --------------------------------------------------------

    db.insert_pitch_frame(
        session["session_id"],
        elapsed,
        frequency,
        confidence,
        expected_freq,
        cent_diff,
        note_index,
    )

    # --------------------------------------------------------
    # Determine correctness
    # --------------------------------------------------------

    is_correct = None
    pitch_direction = None

    if cent_diff is not None:

        is_correct = (
            abs(cent_diff)
            <= settings.PITCH_TOLERANCE_CENTS
        )

        if not is_correct:
            pitch_direction = (
                "high"
                if cent_diff > 0
                else "low"
            )

    # --------------------------------------------------------
    # Send live pitch update
    # --------------------------------------------------------

    pitch_update = {
        "type": "pitch_update",

        # What microphone detected
        "frequency": frequency,
        "note_name": frequency_to_note_name(
            frequency
        ),

        "confidence": confidence,

        # Written score note
        "written_note": written_note,
        "written_freq": written_freq,

        # Concert/sounding target
        "expected_freq": expected_freq,
        "expected_note": expected_concert_note,

        # Instrument information
        "instrument": instrument,
        "instrument_label": instrument_label,

        "is_correct": is_correct,
        "pitch_direction": pitch_direction,

        "note_index": note_index,
        "timestamp": elapsed,

        "engine": pitch_estimator.engine,
    }

    messages = [
        pitch_update
    ]

    # --------------------------------------------------------
    # Mistake detection
    # --------------------------------------------------------

    if (
        expected_freq is not None
        and cent_diff is not None
        and confidence
        >= settings.PITCH_CONFIDENCE_MIN
        and abs(cent_diff)
        > settings.PITCH_TOLERANCE_CENTS
    ):

        db.insert_mistake(
            session["session_id"],
            int(note_index or 0),
            float(expected_freq),
            float(frequency),
            float(cent_diff),
            elapsed,
        )

        direction = (
            "too high"
            if cent_diff > 0
            else "too low"
        )

        messages.append(
            {
                "type": "mistake",
                "message": (
                    f"Pitch is {direction}"
                ),
                "note_index": note_index,

                "expected_freq": expected_freq,
                "expected_note": expected_concert_note,

                "written_note": written_note,
                "written_freq": written_freq,

                "actual_freq": frequency,

                "instrument": instrument,
                "instrument_label": instrument_label,

                "pitch_direction": pitch_direction,

                "timestamp": elapsed,
            }
        )

    return messages


# ============================================================
# PRACTICE WEBSOCKET
# ============================================================

@app.websocket(
    "/ws/practice/{session_id}"
)
async def practice_ws(
    websocket: WebSocket,
    session_id: str,
):

    await websocket.accept()

    # --------------------------------------------------------
    # Load session
    # --------------------------------------------------------

    session = db.get_session(session_id)

    if not session:

        await websocket.send_json(
            {
                "type": "error",
                "code": "SESSION_NOT_FOUND",
                "message": "Session not found",
            }
        )

        await websocket.close(
            code=1008
        )

        return

    # --------------------------------------------------------
    # Validate instrument stored in session
    # --------------------------------------------------------

    try:
        instrument = normalize_instrument(
            session.get("instrument")
        )
    except HTTPException:

        instrument = "flute"

    instrument_label = INSTRUMENT_LABELS[
        instrument
    ]

    # --------------------------------------------------------
    # Load sheet notes
    # --------------------------------------------------------

    sheet = db.get_sheet(
        session["sheet_id"]
    )

    if not sheet:

        await websocket.send_json(
            {
                "type": "error",
                "code": "SHEET_NOT_FOUND",
                "message": "Sheet not found",
            }
        )

        await websocket.close(
            code=1008
        )

        return

    notes = decode_notes_json(
        sheet
    )

    # --------------------------------------------------------
    # Targeted Practice: map "elapsed seconds since this WS session
    # began" through the practiced segments back into the original
    # score's quarter-time space, so the note lookup below lines up
    # with wherever the frontend actually jumped playback to — the
    # backend mirror of buildTargetedTimeline on the frontend, which
    # stitches the same segments for the metronome/cursor. A normal,
    # untargeted session has no segments, so resolve_targeted_elapsed
    # is a no-op passthrough.
    # --------------------------------------------------------

    target_scope = db.get_target_scope(session)
    practice_segments = (target_scope or {}).get("segments") or []

    tempo_for_segments = int(session.get("tempo") or 120)

    resolved_segment_bounds: list[tuple[float, float]] = []

    for segment in practice_segments:
        bounds = measure_time_bounds(
            notes,
            tempo_for_segments,
            int(segment.get("start_measure")),
            int(segment.get("end_measure")),
        )

        if bounds:
            resolved_segment_bounds.append(bounds)

    start_monotonic = time.monotonic()

    # --------------------------------------------------------
    # Notify frontend that WebSocket is ready
    # --------------------------------------------------------

    await websocket.send_json(
        {
            "type": "ready",
            "session_id": session_id,
            "audio_source": settings.AUDIO_SOURCE,
            "instrument": instrument,
            "instrument_label": instrument_label,
            "transposition_semitones": (
                INSTRUMENT_TRANSPOSE_SEMITONES[
                    instrument
                ]
            ),
        }
    )

    # ========================================================
    # HARDWARE AUDIO SOURCE
    # ========================================================

    try:

        if settings.AUDIO_SOURCE == "hardware":

            audio_streamer.start()

            while True:

                frame = await audio_streamer.read_frame(
                    timeout=1.0
                )

                if frame is None:

                    await websocket.send_json(
                        {
                            "type": "warning",
                            "message": (
                                "No audio frame received "
                                "from hardware microphone."
                            ),
                        }
                    )

                    continue

                result = pitch_estimator.estimate(
                    frame,
                    audio_streamer.sample_rate,
                )

                if result is None:
                    continue

                raw_elapsed = (
                    time.monotonic()
                    - start_monotonic
                )

                elapsed = resolve_targeted_elapsed(
                    resolved_segment_bounds,
                    raw_elapsed,
                )

                messages = _build_pitch_messages(
                    session,
                    notes,
                    elapsed,
                    result.frequency,
                    result.confidence,
                )

                for msg in messages:
                    await websocket.send_json(msg)

        # ====================================================
        # BROWSER AUDIO SOURCE
        # ====================================================

        else:

            while True:

                raw = await websocket.receive_text()

                try:
                    msg = json.loads(raw)

                except json.JSONDecodeError:

                    await websocket.send_json(
                        {
                            "type": "error",
                            "code": "BAD_JSON",
                            "message": (
                                "Message is not valid JSON"
                            ),
                        }
                    )

                    continue

                msg_type = msg.get("type")

                # ------------------------------------------------
                # End practice
                # ------------------------------------------------

                if msg_type == "end":

                    await websocket.close()

                    return

                # ------------------------------------------------
                # Metronome acknowledgement
                # ------------------------------------------------

                if msg_type == "metronome_click":

                    await websocket.send_json(
                        {
                            "type": "metronome_ack",
                            "timestamp": utc_now_iso(),
                        }
                    )

                    continue

                # ------------------------------------------------
                # Audio frame
                # ------------------------------------------------

                if msg_type != "audio_frame":

                    await websocket.send_json(
                        {
                            "type": "error",
                            "code": "UNKNOWN_MESSAGE",
                            "message": (
                                "Unknown message type: "
                                f"{msg_type}"
                            ),
                        }
                    )

                    continue

                audio = msg.get("audio") or []

                sample_rate = int(
                    msg.get("sample_rate")
                    or settings.AUDIO_SAMPLE_RATE
                )

                result = pitch_estimator.estimate(
                    np.asarray(
                        audio,
                        dtype=np.float32,
                    ),
                    sample_rate,
                )

                if result is None:

                    await websocket.send_json(
                        {
                            "type": "error",
                            "code": (
                                "PITCH_ESTIMATION_FAILED"
                            ),
                            "message": (
                                "Could not estimate "
                                "pitch from audio frame"
                            ),
                        }
                    )

                    continue

                raw_elapsed = (
                    time.monotonic()
                    - start_monotonic
                )

                elapsed = resolve_targeted_elapsed(
                    resolved_segment_bounds,
                    raw_elapsed,
                )

                messages = _build_pitch_messages(
                    session,
                    notes,
                    elapsed,
                    result.frequency,
                    result.confidence,
                )

                for msg in messages:
                    await websocket.send_json(msg)

    except WebSocketDisconnect:

        return

    finally:

        if settings.AUDIO_SOURCE == "hardware":
            audio_streamer.stop()