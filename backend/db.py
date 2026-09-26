from __future__ import annotations

import json
import os
import sqlite3
from bisect import bisect_left, bisect_right
from pathlib import Path
from typing import Any, Optional

from .settings import DB_PATH, PITCH_CONFIDENCE_MIN, PITCH_TOLERANCE_CENTS, PITCH_WRONG_NOTE_CENTS
from .utils import utc_now_iso

# ---- Practice-result scoring --------------------------------------------------------------
# The pitch detector produces ~40 readings per second. Counting every off-pitch reading as a
# "mistake" makes the result screen report hundreds of mistakes for a handful of wrong notes,
# an accuracy that is really "% of readings in tune", and a measure ranking driven by note
# changes and long notes. In "note" mode (default) each NOTE gets one verdict instead:
#   * only confident readings count (MAISTRO_STATS_MIN_CONFIDENCE, default 0.6);
#   * a note needs at least MAISTRO_STATS_MIN_FRAMES such readings to be judged (default 4);
#   * it is WRONG if at least MAISTRO_STATS_WRONG_SHARE of them are outside the pitch
#     tolerance (default 0.5, i.e. the note was mostly off pitch, not just one stray reading).
# Accuracy = correct notes / judged notes; mistakes = wrong notes; the measure ranking counts
# wrong notes per measure. Set MAISTRO_STATS_MODE=frame for the old per-reading numbers.
STATS_MODE = os.getenv("MAISTRO_STATS_MODE", "note").strip().lower()
STATS_MIN_CONFIDENCE = float(os.getenv("MAISTRO_STATS_MIN_CONFIDENCE", "0.6"))
STATS_MIN_FRAMES = int(os.getenv("MAISTRO_STATS_MIN_FRAMES", "4"))
STATS_WRONG_SHARE = float(os.getenv("MAISTRO_STATS_WRONG_SHARE", "0.5"))

# Mirrors main.py's hardware timing tolerance (same env var names, same defaults), so a note
# is only ever called "missed" once nothing was heard for its whole duration PLUS the same
# slack the live matcher already gives a player running a little late or early -- using a
# tighter window here would flag notes the live feedback itself would not have flagged.
MISSED_LATE_SECONDS = float(os.getenv("MAISTRO_TIMING_LATE_SECONDS", "0.8"))
MISSED_EARLY_SECONDS = float(os.getenv("MAISTRO_TIMING_EARLY_SECONDS", "0.35"))


class Database:
    def __init__(self, path: Path = DB_PATH):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.init()

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        # WAL + NORMAL: no fsync on every commit (a power cut can lose the last few readings but never
        # corrupts the database). On an SD card this is the difference between ~1 ms and tens of ms per write.
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    # ============================================================
    # DATABASE INITIALIZATION
    # ============================================================

    def init(self) -> None:
        with self.connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS sheets (
                    sheet_id TEXT PRIMARY KEY,
                    filename TEXT NOT NULL,
                    notes_count INTEGER NOT NULL,
                    duration_seconds REAL NOT NULL,
                    difficulty_score REAL NOT NULL,
                    musicxml_data TEXT NOT NULL,
                    notes_json TEXT NOT NULL DEFAULT '[]',
                    uploaded_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sessions (
                    session_id TEXT PRIMARY KEY,
                    sheet_id TEXT NOT NULL,
                    instrument TEXT NOT NULL DEFAULT 'flute',
                    transposition_semitones INTEGER NOT NULL DEFAULT 0,
                    tempo INTEGER NOT NULL DEFAULT 120,
                    enable_metronome INTEGER NOT NULL DEFAULT 1,
                    enable_feedback INTEGER NOT NULL DEFAULT 1,
                    started_at TEXT NOT NULL,
                    ended_at TEXT,
                    pitch_accuracy REAL DEFAULT 0,
                    timing_drift_ms REAL DEFAULT 0,
                    mistakes_count INTEGER DEFAULT 0,
                    FOREIGN KEY(sheet_id) REFERENCES sheets(sheet_id)
                );

                CREATE TABLE IF NOT EXISTS pitch_data (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL,
                    timestamp REAL NOT NULL,
                    frequency REAL NOT NULL,
                    confidence REAL NOT NULL,
                    expected_freq REAL,
                    cent_diff REAL,
                    note_index INTEGER,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(session_id) REFERENCES sessions(session_id)
                );

                CREATE TABLE IF NOT EXISTS mistakes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL,
                    note_index INTEGER,
                    expected_freq REAL NOT NULL,
                    actual_freq REAL NOT NULL,
                    cent_diff REAL,
                    error_type TEXT NOT NULL
                        CHECK(error_type IN ('pitch_error', 'timing_error')),
                    timestamp REAL NOT NULL,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(session_id) REFERENCES sessions(session_id)
                );

                CREATE INDEX IF NOT EXISTS idx_pitch_session
                ON pitch_data(session_id);

                CREATE INDEX IF NOT EXISTS idx_mistakes_session
                ON mistakes(session_id);

                CREATE INDEX IF NOT EXISTS idx_sessions_started_at
                ON sessions(started_at);
                """
            )

            # --------------------------------------------------------
            # DATABASE MIGRATION
            #
            # Existing MAIstro databases already have sessions.
            # SQLite CREATE TABLE IF NOT EXISTS will NOT add new
            # columns to an existing table, so we explicitly check
            # and add the instrument fields when necessary.
            # --------------------------------------------------------

            session_columns = {
                row["name"]
                for row in conn.execute(
                    "PRAGMA table_info(sessions)"
                ).fetchall()
            }

            if "instrument" not in session_columns:
                conn.execute(
                    """
                    ALTER TABLE sessions
                    ADD COLUMN instrument TEXT NOT NULL DEFAULT 'flute'
                    """
                )

            if "transposition_semitones" not in session_columns:
                conn.execute(
                    """
                    ALTER TABLE sessions
                    ADD COLUMN transposition_semitones INTEGER NOT NULL DEFAULT 0
                    """
                )

            # target_scope_json: set when a session is a Targeted
            # Practice re-run of a subset of the piece (see
            # StartSessionRequest.target_scope). NULL for a normal,
            # full-piece session.
            if "target_scope_json" not in session_columns:
                conn.execute(
                    """
                    ALTER TABLE sessions
                    ADD COLUMN target_scope_json TEXT
                    """
                )

            # --------------------------------------------------------
            # SHEETS MIGRATION
            #
            # content_hash: SHA-256 of the uploaded file's bytes, used
            # to detect re-uploads of a sheet that's already on file
            # so we can skip re-running OMR and avoid duplicate rows.
            #
            # difficulty_label: persisted at upload time so the sheet
            # library (and any endpoint listing sheets) can show an
            # accurate Beginner/Intermediate/Advanced badge without
            # having to re-parse and re-analyze the MusicXML.
            # --------------------------------------------------------

            sheet_columns = {
                row["name"]
                for row in conn.execute(
                    "PRAGMA table_info(sheets)"
                ).fetchall()
            }

            if "content_hash" not in sheet_columns:
                conn.execute(
                    """
                    ALTER TABLE sheets
                    ADD COLUMN content_hash TEXT
                    """
                )

            if "difficulty_label" not in sheet_columns:
                conn.execute(
                    """
                    ALTER TABLE sheets
                    ADD COLUMN difficulty_label TEXT NOT NULL DEFAULT 'Beginner'
                    """
                )

            # instrument: which instrument was selected the FIRST
            # time this sheet was uploaded. Kept for historical
            # reference only — folder membership is now tracked by
            # sheet_instruments below, since the same sheet can
            # legitimately be practiced on more than one instrument.
            if "instrument" not in sheet_columns:
                conn.execute(
                    """
                    ALTER TABLE sheets
                    ADD COLUMN instrument TEXT NOT NULL DEFAULT 'flute'
                    """
                )

            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_sheets_content_hash
                ON sheets(content_hash)
                """
            )

            # --------------------------------------------------------
            # SHEET <-> INSTRUMENT ASSOCIATIONS
            #
            # A sheet can be uploaded once and later reused under a
            # different instrument (e.g. a flute player and a
            # clarinet player both practicing "Ode to Joy"). Each
            # (sheet, instrument) pairing that's ever been used gets
            # recorded here, so the sheet shows up in every relevant
            # instrument's folder in the library — not just the one
            # it happened to be uploaded under first.
            # --------------------------------------------------------

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS sheet_instruments (
                    sheet_id TEXT NOT NULL,
                    instrument TEXT NOT NULL,
                    first_used_at TEXT NOT NULL,
                    PRIMARY KEY (sheet_id, instrument),
                    FOREIGN KEY(sheet_id) REFERENCES sheets(sheet_id)
                );
                """
            )

            # One-time backfill for sheets that predate this table,
            # using each sheet's original instrument column so
            # nothing disappears from the library after upgrading.
            # INSERT OR IGNORE makes this safe to run on every
            # startup — already-backfilled sheets are skipped.
            conn.execute(
                """
                INSERT OR IGNORE INTO sheet_instruments (
                    sheet_id, instrument, first_used_at
                )
                SELECT sheet_id, instrument, uploaded_at
                FROM sheets
                """
            )

    # ============================================================
    # SHEETS
    # ============================================================

    def insert_sheet(self, sheet: dict[str, Any]) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO sheets(
                    sheet_id,
                    filename,
                    notes_count,
                    duration_seconds,
                    difficulty_score,
                    difficulty_label,
                    instrument,
                    content_hash,
                    musicxml_data,
                    notes_json,
                    uploaded_at
                )
                VALUES(
                    :sheet_id,
                    :filename,
                    :notes_count,
                    :duration_seconds,
                    :difficulty_score,
                    :difficulty_label,
                    :instrument,
                    :content_hash,
                    :musicxml_data,
                    :notes_json,
                    :uploaded_at
                )
                """,
                {
                    **sheet,
                    "difficulty_label": sheet.get("difficulty_label")
                    or "Beginner",
                    "instrument": sheet.get("instrument")
                    or "flute",
                    "content_hash": sheet.get("content_hash"),
                },
            )

    def get_sheet(
        self,
        sheet_id: str,
    ) -> Optional[dict[str, Any]]:
        with self.connect() as conn:
            row = conn.execute(
                """
                SELECT *
                FROM sheets
                WHERE sheet_id=?
                """,
                (sheet_id,),
            ).fetchone()

            return dict(row) if row else None

    def get_latest_sheet(self) -> Optional[dict[str, Any]]:
        with self.connect() as conn:
            row = conn.execute(
                """
                SELECT *
                FROM sheets
                ORDER BY uploaded_at DESC
                LIMIT 1
                """
            ).fetchone()

            return dict(row) if row else None

    def get_sheet_by_hash(
        self,
        content_hash: Optional[str],
    ) -> Optional[dict[str, Any]]:
        """
        Look up a previously uploaded sheet by the SHA-256 hash of
        its source file bytes. Used to detect re-uploads of a sheet
        that's already on file, so OMR doesn't have to run again.
        """

        if not content_hash:
            return None

        with self.connect() as conn:
            row = conn.execute(
                """
                SELECT *
                FROM sheets
                WHERE content_hash=?
                """,
                (content_hash,),
            ).fetchone()

            return dict(row) if row else None

    def register_sheet_instrument(
        self,
        sheet_id: str,
        instrument: str,
        timestamp: str,
    ) -> bool:
        """
        Records that a sheet has been used with a given instrument,
        so it shows up in that instrument's library folder too.
        Safe to call every time a sheet is uploaded/reused — the
        (sheet_id, instrument) pair is only ever recorded once.

        Returns True if this was a NEW association (didn't already
        exist), False if it was already registered.
        """

        with self.connect() as conn:
            cursor = conn.execute(
                """
                INSERT OR IGNORE INTO sheet_instruments (
                    sheet_id, instrument, first_used_at
                )
                VALUES (?, ?, ?)
                """,
                (sheet_id, instrument, timestamp),
            )

            return cursor.rowcount > 0

    def remove_sheet_instrument(
        self,
        sheet_id: str,
        instrument: str,
    ) -> tuple[bool, int]:
        """
        Un-files a sheet from one instrument's library folder —
        removes only the (sheet_id, instrument) association. Never
        touches the sheets or sessions tables, so this can't fail
        on a foreign key constraint and never risks practice
        history, unlike deleting a sheet outright.

        If this was the sheet's only remaining instrument
        association, the sheet simply stops appearing in the
        library (list_sheets() joins on this table) — the
        underlying sheet row and any sessions against it are left
        completely intact. Re-uploading the same file later will
        find it again via the content hash and re-file it.

        Returns (removed, remaining_count). removed is True only if
        a matching (sheet_id, instrument) row actually existed and
        was deleted — False means nothing matched (e.g. it was
        already removed, or the instrument value didn't match what
        was stored), which the remaining count alone can't tell you
        since it looks identical either way.
        """

        with self.connect() as conn:
            cursor = conn.execute(
                """
                DELETE FROM sheet_instruments
                WHERE sheet_id=? AND instrument=?
                """,
                (sheet_id, instrument),
            )

            removed = cursor.rowcount > 0

            row = conn.execute(
                """
                SELECT COUNT(*) AS count
                FROM sheet_instruments
                WHERE sheet_id=?
                """,
                (sheet_id,),
            ).fetchone()

            return removed, (row["count"] if row else 0)

    def list_sheets(
        self,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        """
        Lightweight listing for the sheet library — deliberately
        excludes musicxml_data and notes_json (large blobs not
        needed until a specific sheet is actually selected).

        Joins against sheet_instruments rather than reading
        sheets.instrument directly, so a sheet that's been used
        with more than one instrument produces one row per
        instrument — it shows up in every folder it belongs in,
        not just the one it was originally uploaded under.
        """

        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT
                    sh.sheet_id,
                    sh.filename,
                    sh.notes_count,
                    sh.duration_seconds,
                    sh.difficulty_score,
                    sh.difficulty_label,
                    si.instrument,
                    sh.uploaded_at
                FROM sheets sh
                JOIN sheet_instruments si
                    ON si.sheet_id = sh.sheet_id
                ORDER BY sh.uploaded_at DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()

            return [dict(row) for row in rows]

    # ============================================================
    # PRACTICE SESSIONS
    # ============================================================

    def create_session(
        self,
        session: dict[str, Any],
    ) -> None:
        """
        Create a practice session.

        The session stores the instrument and its transposition
        separately from the uploaded sheet.

        Example:
            instrument = "clarinet_bb"
            transposition_semitones = -2
        """

        instrument = session.get("instrument") or "flute"
        transposition_semitones = int(
            session.get("transposition_semitones", 0)
        )

        target_scope = session.get("target_scope")

        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO sessions(
                    session_id,
                    sheet_id,
                    instrument,
                    transposition_semitones,
                    tempo,
                    enable_metronome,
                    enable_feedback,
                    target_scope_json,
                    started_at
                )
                VALUES(
                    :session_id,
                    :sheet_id,
                    :instrument,
                    :transposition_semitones,
                    :tempo,
                    :enable_metronome,
                    :enable_feedback,
                    :target_scope_json,
                    :started_at
                )
                """,
                {
                    **session,
                    "instrument": instrument,
                    "transposition_semitones": transposition_semitones,
                    "target_scope_json": (
                        json.dumps(target_scope)
                        if target_scope
                        else None
                    ),
                },
            )

    def get_target_scope(
        self,
        session: dict[str, Any],
    ) -> Optional[dict[str, Any]]:
        """
        Decode a session's Targeted Practice scope, if any. Returns
        None for a normal, full-piece session.
        """

        raw = session.get("target_scope_json")

        if not raw:
            return None

        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            return None

    def get_session(
        self,
        session_id: str,
    ) -> Optional[dict[str, Any]]:
        with self.connect() as conn:
            row = conn.execute(
                """
                SELECT *
                FROM sessions
                WHERE session_id=?
                """,
                (session_id,),
            ).fetchone()

            return dict(row) if row else None

    # ============================================================
    # PRACTICE HISTORY
    # ============================================================

    def get_practice_history(
        self,
    ) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT
                    s.session_id,
                    s.sheet_id,
                    sh.filename,

                    s.instrument,
                    s.transposition_semitones,

                    s.tempo,
                    s.enable_metronome,
                    s.enable_feedback,

                    s.started_at,
                    s.ended_at,

                    s.pitch_accuracy,
                    s.timing_drift_ms,
                    s.mistakes_count

                FROM sessions s

                LEFT JOIN sheets sh
                    ON s.sheet_id = sh.sheet_id

                WHERE s.ended_at IS NOT NULL

                ORDER BY s.started_at DESC
                """
            ).fetchall()

        return [dict(row) for row in rows]

    # ============================================================
    # PITCH DATA
    # ============================================================

    def insert_pitch_frame(
        self,
        session_id: str,
        timestamp: float,
        frequency: float,
        confidence: float,
        expected_freq: Optional[float],
        cent_diff: Optional[float],
        note_index: Optional[int],
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO pitch_data(
                    session_id,
                    timestamp,
                    frequency,
                    confidence,
                    expected_freq,
                    cent_diff,
                    note_index,
                    created_at
                )
                VALUES(
                    ?, ?, ?, ?, ?, ?, ?, ?
                )
                """,
                (
                    session_id,
                    timestamp,
                    frequency,
                    confidence,
                    expected_freq,
                    cent_diff,
                    note_index,
                    utc_now_iso(),
                ),
            )

    # ============================================================
    # MISTAKES
    # ============================================================

    def insert_mistake(
        self,
        session_id: str,
        note_index: int,
        expected_freq: float,
        actual_freq: float,
        cent_diff: float,
        timestamp: float,
        error_type: str = "pitch_error",
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO mistakes(
                    session_id,
                    note_index,
                    expected_freq,
                    actual_freq,
                    cent_diff,
                    error_type,
                    timestamp,
                    created_at
                )
                VALUES(
                    ?, ?, ?, ?, ?, ?, ?, ?
                )
                """,
                (
                    session_id,
                    note_index,
                    expected_freq,
                    actual_freq,
                    cent_diff,
                    error_type,
                    timestamp,
                    utc_now_iso(),
                ),
            )

    # ============================================================
    # END SESSION
    # ============================================================

    def finish_session(
        self,
        session_id: str,
    ) -> dict[str, Any]:
        stats = self.compute_session_stats(session_id)

        ended_at = utc_now_iso()

        with self.connect() as conn:
            conn.execute(
                """
                UPDATE sessions
                SET
                    ended_at=?,
                    pitch_accuracy=?,
                    timing_drift_ms=?,
                    mistakes_count=?
                WHERE session_id=?
                """,
                (
                    ended_at,
                    stats["pitch_accuracy"],
                    stats["timing_drift_ms"],
                    stats["mistakes_count"],
                    session_id,
                ),
            )

        stats["ended_at"] = ended_at

        return stats

    # ============================================================
    # MISSED NOTES
    # ============================================================

    def missed_notes(
        self,
        session_id: str,
        sheet: dict[str, Any],
        tempo: int,
        note_index_filter: Optional[set[int]] = None,
    ) -> set[int]:
        """Note indices (from the sheet, rests excluded) with NO pitch_data rows at all
        inside their own time window (padded by MISSED_EARLY_SECONDS / MISSED_LATE_SECONDS,
        the same slack the live matcher gives a player running late or early) -- nothing was
        heard while that note was due, not even a low-confidence reading, as opposed to a
        note that was attempted but too quiet/brief to confidently judge (see note_results'
        STATS_MIN_FRAMES -- that case counts as attempted, not missed).

        The padding is clamped so it never crosses into a NEIGHBOURING note's own nominal
        window. MISSED_LATE_SECONDS (0.8s by default) is longer than plenty of real notes,
        so two adjacent notes sharing the same pitch (or close in time generally) would
        otherwise let the correctly, on-time played NEXT note's own readings satisfy the
        PREVIOUS note's padded window and mask it as "attempted" when it was actually
        skipped -- confirmed directly against a real session: an unpadded, unclamped window
        undercounted missed notes exactly this way.

        Every pitch_data row, at every confidence, is written whenever the pitch estimator
        returns anything at all (see main.py's hardware loop and PitchEstimator.estimate),
        so an empty (clamped) window really does mean silence throughout -- PROVIDED
        PITCH_MIN_RMS is set above the room's own noise floor (see settings.py); without it,
        ambient sound alone can register a low-confidence reading and make a genuinely
        skipped note look attempted instead. Calibrate PITCH_MIN_RMS with mic_test.py if
        "missed" undercounts.
        """
        notes = sheet["notes_json"]

        if isinstance(notes, str):
            notes = json.loads(notes)

        spq = 60.0 / max(int(tempo or 120), 1)

        sounding = [n for n in notes if not n.get("is_rest")]

        windows: list[tuple[int, float, float]] = []

        for position, note in enumerate(sounding):
            own_start = float(note["start_quarter"]) * spq
            own_stop = own_start + float(note["duration_quarter"]) * spq

            start = own_start - MISSED_EARLY_SECONDS
            stop = own_stop + MISSED_LATE_SECONDS

            if position > 0:
                prev_stop = (
                    float(sounding[position - 1]["start_quarter"])
                    + float(sounding[position - 1]["duration_quarter"])
                ) * spq
                start = max(start, prev_stop)

            if position + 1 < len(sounding):
                next_start = float(sounding[position + 1]["start_quarter"]) * spq
                stop = min(stop, next_start)

            windows.append((note["index"], start, max(stop, start)))

        with self.connect() as conn:
            # A single very-low-confidence reading right at a note's boundary is not
            # reliable evidence of an attempt -- it is often just the natural decay/release
            # tail of the PREVIOUS note bleeding into the rolling analysis window a moment
            # after that note actually ended (confirmed directly: ~0.1 confidence, right at
            # a boundary, in an otherwise genuinely silent window). PITCH_CONFIDENCE_MIN is
            # the same bar the app already uses elsewhere for "a real enough reading to act
            # on" (the mistake-insertion gate), so a note only escapes "missed" once
            # something crosses that same bar, not merely because a row exists at all.
            rows = conn.execute(
                "SELECT timestamp FROM pitch_data WHERE session_id=? AND confidence >= ? ORDER BY timestamp",
                (session_id, PITCH_CONFIDENCE_MIN),
            ).fetchall()

        timestamps = [float(r["timestamp"]) for r in rows]

        missed: set[int] = set()

        for index, start, stop in windows:
            if note_index_filter is not None and index not in note_index_filter:
                continue

            # Any timestamp landing in [start, stop) means SOME sound was picked up while
            # this note was due, whichever note it ended up attributed to -- attribution
            # quirks near a boundary do not matter here, only whether the room was silent.
            lo = bisect_left(timestamps, start)
            hi = bisect_right(timestamps, stop)

            if lo == hi:
                missed.add(index)

        return missed

    def notes_in_scope(
        self,
        sheet: dict[str, Any],
        note_index_filter: Optional[set[int]] = None,
    ) -> set[int]:
        """Every non-rest note index in the sheet, or just the ones note_index_filter keeps
        (Targeted Practice re-scoring a session to a handful of measures) -- the denominator
        "missed" and "attempted" are measured against."""
        notes = sheet["notes_json"]

        if isinstance(notes, str):
            notes = json.loads(notes)

        return {
            note["index"]
            for note in notes
            if not note.get("is_rest")
            and (note_index_filter is None or note["index"] in note_index_filter)
        }

    # ============================================================
    # NOTE-LEVEL RESULTS
    # ============================================================

    def note_results(
        self,
        session_id: str,
        note_index_filter: Optional[set[int]] = None,
    ) -> dict[int, dict[str, Any]]:
        """One verdict per note, from the pitch frames stored for the session (see the
        STATS_* settings at the top of this file). Notes with too few confident readings
        (skipped, or too quiet to trust) are simply not judged."""

        if note_index_filter is not None and len(note_index_filter) == 0:
            return {}

        filter_clause = ""
        filter_params: tuple[Any, ...] = ()

        if note_index_filter is not None:
            placeholders = ",".join("?" for _ in note_index_filter)
            filter_clause = f" AND note_index IN ({placeholders})"
            filter_params = tuple(note_index_filter)

        with self.connect() as conn:
            rows = conn.execute(
                f"""
                SELECT note_index, cent_diff
                FROM pitch_data
                WHERE session_id=?
                  AND note_index IS NOT NULL
                  AND cent_diff IS NOT NULL
                  AND confidence >= ?
                  {filter_clause}
                """,
                (session_id, STATS_MIN_CONFIDENCE, *filter_params),
            ).fetchall()

        per_note: dict[int, list[float]] = {}

        for row in rows:
            per_note.setdefault(int(row["note_index"]), []).append(
                abs(float(row["cent_diff"]))
            )

        results: dict[int, dict[str, Any]] = {}

        for index, cents in per_note.items():
            if len(cents) < STATS_MIN_FRAMES:
                continue

            # A note-level "mistake" means a genuinely WRONG note (see PITCH_WRONG_NOTE_CENTS),
            # not merely out of tune -- that softer case is surfaced separately (amber on the
            # score) but does not count against accuracy or drive the targeted-practice list.
            wrong_frames = sum(
                1 for c in cents if c > PITCH_WRONG_NOTE_CENTS
            )

            results[index] = {
                "frames": len(cents),
                "wrong_frames": wrong_frames,
                "wrong": wrong_frames / len(cents) >= STATS_WRONG_SHARE,
                "avg_abs_cents": sum(cents) / len(cents),
            }

        return results

    # ============================================================
    # SESSION STATISTICS
    # ============================================================

    def compute_session_stats(
        self,
        session_id: str,
        note_index_filter: Optional[set[int]] = None,
    ) -> dict[str, Any]:

        # When a filter is given (Targeted Practice re-scoring a
        # session that played the full piece but should only be
        # judged on a handful of measures), restrict both queries to
        # those note indices. `None` preserves the original,
        # whole-session behavior for every existing caller.
        filter_clause = ""
        filter_params: tuple[Any, ...] = ()

        if note_index_filter is not None:
            placeholders = ",".join(
                "?" for _ in note_index_filter
            )
            filter_clause = (
                f" AND note_index IN ({placeholders})"
            )
            filter_params = tuple(note_index_filter)

        with self.connect() as conn:
            frames = conn.execute(
                f"""
                SELECT
                    cent_diff,
                    confidence
                FROM pitch_data
                WHERE session_id=?
                  AND cent_diff IS NOT NULL
                  {filter_clause}
                """,
                (session_id, *filter_params),
            ).fetchall()

            mistakes_count = conn.execute(
                f"""
                SELECT COUNT(*) AS c
                FROM mistakes
                WHERE session_id=?
                  {filter_clause}
                """,
                (session_id, *filter_params),
            ).fetchone()["c"]

            session = conn.execute(
                """
                SELECT *
                FROM sessions
                WHERE session_id=?
                """,
                (session_id,),
            ).fetchone()

        sheet = self.get_sheet(session["sheet_id"]) if session else None

        valid = [
            abs(float(row["cent_diff"])) <= 50
            for row in frames
            if row["cent_diff"] is not None
        ]

        pitch_accuracy = (
            sum(valid) / len(valid)
            if valid
            else 0.0
        )

        notes_total = 0
        notes_missed = 0
        notes_attempted = 0
        notes_correct: Optional[int] = None

        if STATS_MODE != "frame" and sheet is not None:
            note_results = self.note_results(
                session_id,
                note_index_filter,
            )

            scope = self.notes_in_scope(sheet, note_index_filter)
            missed = self.missed_notes(session_id, sheet, session["tempo"], note_index_filter)

            notes_total = len(scope)
            notes_missed = len(missed)
            notes_attempted = notes_total - notes_missed

            # If no note had enough confident readings to judge (very quiet playing, or a
            # register the detector is unsure about), keep the per-reading numbers computed
            # above rather than reporting a misleading 0 %. Same fallback if the sheet had
            # no notes at all to begin with.
            if note_results or notes_missed:
                wrong_notes = sum(
                    1 for r in note_results.values() if r["wrong"]
                )

                # A note that was attempted (something was heard) but never collected
                # enough confident readings to judge (fewer than STATS_MIN_FRAMES) is
                # neither in note_results nor in "missed" -- there is no evidence it was
                # wrong, so it counts toward accuracy the same as a confirmed-correct note,
                # not against it (see the design discussion this implements).
                notes_correct = notes_total - notes_missed - wrong_notes

                pitch_accuracy = (
                    notes_correct / notes_total if notes_total else 0.0
                )
                mistakes_count = wrong_notes

        # Timing drift is currently reserved for
        # onset/timing detection.
        timing_drift_ms = 0.0

        return {
            "session_id": session_id,
            "pitch_frames_count": len(frames),
            "pitch_accuracy": float(pitch_accuracy),
            "timing_drift_ms": float(timing_drift_ms),
            "mistakes_count": int(mistakes_count),
            "notes_total": int(notes_total),
            "notes_missed": int(notes_missed),
            "notes_attempted": int(notes_attempted),
            "notes_correct": (
                int(notes_correct) if notes_correct is not None else None
            ),
            "started_at": (
                session["started_at"]
                if session
                else ""
            ),
            "ended_at": (
                session["ended_at"]
                if session
                else None
            ),
        }

    # ============================================================
    # RECENT MISTAKES
    # ============================================================

    def get_recent_mistakes(
        self,
        session_id: str,
        limit: int = 25,
    ) -> list[dict[str, Any]]:

        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT
                    note_index,
                    expected_freq,
                    actual_freq,
                    cent_diff,
                    error_type,
                    timestamp
                FROM mistakes
                WHERE session_id=?
                ORDER BY id DESC
                LIMIT ?
                """,
                (
                    session_id,
                    limit,
                ),
            ).fetchall()

        return [dict(row) for row in rows]

    # ============================================================
    # NOTE <-> MEASURE LOOKUP
    # ============================================================

    def _note_to_measure(
        self,
        sheet: Optional[dict[str, Any]],
    ) -> dict[int, Any]:
        notes = decode_notes_json(sheet)

        return {
            int(note["index"]): note.get("measure")
            for note in notes
        }

    def note_indices_for_measures(
        self,
        sheet: Optional[dict[str, Any]],
        measures: list[int],
    ) -> set[int]:
        """
        Inverse of _note_to_measure — every note index that falls
        within the given measure numbers. Used to filter a session's
        stats down to a Targeted Practice selection of discrete,
        non-contiguous measures.
        """

        wanted = {int(m) for m in measures}

        return {
            note_index
            for note_index, measure in self._note_to_measure(
                sheet
            ).items()
            if measure is not None and int(measure) in wanted
        }

    # ============================================================
    # DIFFICULT MEASURES
    # ============================================================

    def difficult_measures(
        self,
        session_id: str,
    ) -> list[dict[str, Any]]:

        session = self.get_session(session_id)

        if not session:
            return []

        sheet = self.get_sheet(
            session["sheet_id"]
        )

        note_to_measure = self._note_to_measure(sheet)

        if STATS_MODE != "frame":
            by_measure: dict[Any, dict[str, Any]] = {}

            for index, result in self.note_results(session_id).items():
                if not result["wrong"]:
                    continue

                measure = note_to_measure.get(index, None)
                key = measure if measure is not None else "unknown"

                item = by_measure.setdefault(
                    key,
                    {
                        "measure": key,
                        "mistakes": 0,
                        "avg_abs_cents": 0.0,
                        "notes": [],
                    },
                )

                item["mistakes"] += 1
                item["notes"].append(index)
                item["avg_abs_cents"] = max(
                    float(item["avg_abs_cents"]),
                    float(result["avg_abs_cents"]),
                )

            return sorted(
                by_measure.values(),
                key=lambda item: (item["mistakes"], item["avg_abs_cents"]),
                reverse=True,
            )

        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT
                    note_index,
                    COUNT(*) AS c,
                    AVG(ABS(cent_diff)) AS avg_abs_cents
                FROM mistakes
                WHERE session_id=?
                GROUP BY note_index
                """,
                (session_id,),
            ).fetchall()

        measures: dict[Any, dict[str, Any]] = {}

        for row in rows:
            measure = note_to_measure.get(
                int(row["note_index"]),
                None,
            )

            key = (
                measure
                if measure is not None
                else "unknown"
            )

            item = measures.setdefault(
                key,
                {
                    "measure": key,
                    "mistakes": 0,
                    "avg_abs_cents": 0.0,
                    "notes": [],
                },
            )

            item["mistakes"] += int(row["c"])

            item["notes"].append(
                int(row["note_index"])
            )

            item["avg_abs_cents"] = max(
                float(item["avg_abs_cents"]),
                float(
                    row["avg_abs_cents"] or 0
                ),
            )

        return sorted(
            measures.values(),
            key=lambda item: item["mistakes"],
            reverse=True,
        )


# ================================================================
# NOTES JSON HELPER
# ================================================================

def decode_notes_json(
    sheet: dict[str, Any] | None,
) -> list[dict[str, Any]]:

    if not sheet:
        return []

    try:
        return json.loads(
            sheet.get("notes_json") or "[]"
        )
    except json.JSONDecodeError:
        return []