from __future__ import annotations

import json
import os
import sqlite3
from bisect import bisect_left, bisect_right
from pathlib import Path
from typing import Any, Optional

from .settings import (
    DB_PATH,
    NOTE_VERDICT_CONFIDENCE_MIN,
    NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE,
    NOTE_VERDICT_CONSECUTIVE_WRONG,
    PITCH_CONFIDENCE_MIN,
    PITCH_TOLERANCE_CENTS,
    PITCH_WRONG_NOTE_CENTS,
)
from .utils import utc_now_iso

# ---- Practice-result scoring --------------------------------------------------------------
# The pitch detector produces ~40 readings per second. Counting every off-pitch reading as a
# "mistake" makes the result screen report hundreds of mistakes for a handful of wrong notes,
# an accuracy that is really "% of readings in tune", and a measure ranking driven by note
# changes and long notes. In "note" mode (default) each NOTE gets one verdict instead:
#   * it is WRONG if it meets the same wrong-note rule the live score marking uses (a run of
#     NOTE_VERDICT_CONSECUTIVE_WRONG confident wrong_note readings -- see
#     replay_note_verdict and settings.py), so a note painted red always counts as a mistake;
#   * otherwise it needs at least MAISTRO_STATS_MIN_FRAMES readings at or above
#     MAISTRO_STATS_MIN_CONFIDENCE (defaults 4 and 0.6) to be judged correct.
# Accuracy = correct notes / judged notes; mistakes = wrong notes; the measure ranking counts
# wrong notes per measure. Set MAISTRO_STATS_MODE=frame for the old per-reading numbers.
STATS_MODE = os.getenv("MAISTRO_STATS_MODE", "note").strip().lower()
STATS_MIN_CONFIDENCE = float(os.getenv("MAISTRO_STATS_MIN_CONFIDENCE", "0.6"))
STATS_MIN_FRAMES = int(os.getenv("MAISTRO_STATS_MIN_FRAMES", "4"))

# Verdict tiers, worst wins (same order as Controls.jsx's verdictTier).
_VERDICT_TIER = {"wrong": 3, "out_of_tune_high": 2, "out_of_tune_low": 2}


def replay_note_verdict(signed_cents: list[float]) -> Optional[str]:
    """The live per-note marking rule (Controls.jsx recordNoteVerdictFrame), replayed over
    ONE note's frames in arrival order. Pass only frames with confidence >=
    NOTE_VERDICT_CONFIDENCE_MIN. Returns 'wrong', 'out_of_tune_high', 'out_of_tune_low'
    or None (never marked). Sticky like the live mark: the worst tier reached wins, and
    within the amber tier the first direction decided is kept."""
    out_of_tune = wrong_note = 0
    verdict: Optional[str] = None

    for cents in signed_cents:
        magnitude = abs(cents)

        if magnitude <= PITCH_TOLERANCE_CENTS:
            out_of_tune = wrong_note = 0
            continue

        out_of_tune += 1
        if magnitude > PITCH_WRONG_NOTE_CENTS:
            wrong_note += 1

        if wrong_note >= NOTE_VERDICT_CONSECUTIVE_WRONG:
            candidate = "wrong"
        elif out_of_tune >= NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE:
            candidate = "out_of_tune_high" if cents > 0 else "out_of_tune_low"
        else:
            continue

        if _VERDICT_TIER[candidate] > _VERDICT_TIER.get(verdict, 0):
            verdict = candidate

    return verdict

# Mirrors main.py's hardware timing tolerance (same env var names, same defaults), so a note
# is only ever called "missed" once nothing was heard for its whole duration PLUS the same
# slack the live matcher already gives a player running a little late or early -- using a
# tighter window here would flag notes the live feedback itself would not have flagged.
MISSED_LATE_SECONDS = float(os.getenv("MAISTRO_TIMING_LATE_SECONDS", "0.8"))
MISSED_EARLY_SECONDS = float(os.getenv("MAISTRO_TIMING_EARLY_SECONDS", "0.35"))

# ---- Accuracy formula versioning ----------------------------------------------------------
# sessions.pitch_accuracy is a STORED column, written once by finish_session and read
# directly by get_practice_history (the Practice History list) rather than recomputed on
# every read -- unlike compute_session_stats' live callers (GET /stats/{id}), which always
# reflect whatever formula is live today. That split meant a formula change (adding
# uncertain_notes exclusion, below) would silently mix two different definitions in the same
# history list with no marker: old sessions keep their original stored figure, new ones get
# the new one, and a user reads a definitional change as a drop in their playing.
#
# CURRENT_STATS_VERSION is bumped whenever the accuracy FORMULA itself changes (not for a
# threshold tuning that was already in effect -- this is about the shape of the computation,
# not its constants). get_practice_history recomputes every session live under today's
# formula for DISPLAY, so the numbers shown are always internally consistent; the ORIGINAL
# stored value is preserved separately (sessions.pitch_accuracy_original, sessions.
# stats_version -- see the DATABASE MIGRATION block in init()) so nothing is overwritten and
# the frontend can render a one-time "methodology updated" marker at the point in a
# chronological list where stats_version changes, rather than a silent number jump.
#
#   v1 -- original formula. A note with zero CONFIDENT (>=STATS_MIN_CONFIDENCE) readings was
#         counted as correct by omission: neither "missed" (something below even
#         PITCH_CONFIDENCE_MIN was heard) nor "wrong" (never reached note_results at all),
#         so it fell through both checks and inflated the reported percentage.
#   v2 -- adds uncertain_notes: a note with SOME reading in its window but ALL of them below
#         STATS_MIN_CONFIDENCE is now excluded from the accuracy ratio entirely (neither
#         numerator nor denominator) instead of counted as correct. See uncertain_notes and
#         compute_session_stats.
#   v3 -- a note is WRONG when it meets the live score marking's rule (a run of
#         NOTE_VERDICT_CONSECUTIVE_WRONG readings at >= NOTE_VERDICT_CONFIDENCE_MIN beyond
#         PITCH_WRONG_NOTE_CENTS -- see replay_note_verdict), replacing the old majority
#         rule (>= STATS_WRONG_SHARE of its readings off), so every note painted red counts
#         as a mistake. Such a note is wrong even with fewer than STATS_MIN_FRAMES readings,
#         and a note that is wrong is no longer also counted uncertain. A note that is both
#         wrong (painted red) and missed (nothing in its own time window) now counts as
#         wrong, not missed. See note_verdicts.
#   v4 -- Targeted Practice sessions are scored only over their selected measures
#         everywhere, including Practice History: "range" sessions too (they used to be
#         scored over the whole piece, so every note outside the range counted as missed),
#         and finish_session / get_practice_history now apply the same scoping as GET /stats
#         (see target_note_filter / compute_scoped_session_stats).
CURRENT_STATS_VERSION = 4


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
                    -- See "Accuracy formula versioning" above. stats_version is the
                    -- formula pitch_accuracy was computed under; pitch_accuracy_original
                    -- is only ever set by the one-time migration backfill, never by
                    -- finish_session, and preserves what a session originally reported
                    -- before any later recomputation-for-display.
                    stats_version INTEGER NOT NULL DEFAULT 1,
                    pitch_accuracy_original REAL,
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

            # stats_version / pitch_accuracy_original: see "Accuracy formula
            # versioning" near the top of this file. DEFAULT 1 on the new
            # column means every pre-existing row is correctly labeled as
            # having been scored under the ONLY formula that existed before
            # this migration, with no backfill needed for the version number
            # itself -- only the archival copy (next block) needs a one-time
            # write.
            stats_version_is_new = "stats_version" not in session_columns

            if stats_version_is_new:
                conn.execute(
                    """
                    ALTER TABLE sessions
                    ADD COLUMN stats_version INTEGER NOT NULL DEFAULT 1
                    """
                )

            if "pitch_accuracy_original" not in session_columns:
                conn.execute(
                    """
                    ALTER TABLE sessions
                    ADD COLUMN pitch_accuracy_original REAL
                    """
                )

            # One-time archival backfill: preserve whatever is CURRENTLY in
            # pitch_accuracy for every row scored under v1, before anything
            # ever recomputes/overwrites it for display. Guarded by
            # stats_version_is_new so this only ever runs on the single
            # migration that introduces the column -- on every later
            # startup, the column already exists and this block is skipped
            # entirely, so a row finished under v1 and never since reopened
            # keeps its original archival copy untouched. Does not touch
            # stats_version itself (stays at its DEFAULT 1, see above) --
            # only pitch_accuracy_original is new data here.
            if stats_version_is_new:
                conn.execute(
                    """
                    UPDATE sessions
                    SET pitch_accuracy_original = pitch_accuracy
                    WHERE stats_version = 1
                      AND pitch_accuracy_original IS NULL
                      AND pitch_accuracy IS NOT NULL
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

    def target_measures(
        self,
        session: dict[str, Any],
    ) -> Optional[set[int]]:
        """The measures a Targeted Practice session is judged on, or None for a full-piece
        session. "measures" mode: the picked measures. "range" mode: every measure from
        start to end (the union of its segments). Both modes are scored only on these, so
        nothing outside them counts as missed or is marked on the score."""
        scope = self.get_target_scope(session)

        if not scope:
            return None

        if scope.get("mode") == "measures":
            return {int(m) for m in scope.get("measures") or []}

        if scope.get("mode") == "range":
            segments = scope.get("segments") or [
                {"start_measure": scope.get("start_measure"), "end_measure": scope.get("end_measure")}
            ]
            measures: set[int] = set()

            for segment in segments:
                start, end = segment.get("start_measure"), segment.get("end_measure")
                if start is not None and end is not None:
                    measures.update(range(int(start), int(end) + 1))

            return measures

        return None

    def target_note_filter(
        self,
        session: Optional[dict[str, Any]],
    ) -> Optional[set[int]]:
        """compute_session_stats' note_index_filter for a session: the notes in its
        target_measures, or None (whole piece) for a full-piece session."""
        if not session:
            return None

        measures = self.target_measures(session)

        if measures is None:
            return None

        return self.note_indices_for_measures(
            self.get_sheet(session["sheet_id"]),
            sorted(measures),
        )

    def compute_scoped_session_stats(
        self,
        session_id: str,
    ) -> dict[str, Any]:
        """compute_session_stats scoped to the session's Targeted Practice measures -- the
        ONE scoping GET /stats, the coach/MCP, finish_session (the stored figures) and
        get_practice_history all use, so a session shows the same accuracy, wrong count and
        missed count everywhere."""
        return self.compute_session_stats(
            session_id,
            self.target_note_filter(self.get_session(session_id)),
        )

    def earlier_finished_sessions(
        self,
        sheet_id: str,
        session_id: str,
        started_at: str,
    ) -> list[dict[str, Any]]:
        """Finished sessions of the same sheet that started before started_at, newest first
        (lightweight: no stats are computed, unlike get_practice_history)."""
        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT *
                FROM sessions
                WHERE sheet_id=?
                  AND session_id != ?
                  AND ended_at IS NOT NULL
                  AND started_at < ?
                ORDER BY started_at DESC
                """,
                (sheet_id, session_id, started_at),
            ).fetchall()

        return [dict(row) for row in rows]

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
        """Every ended session, newest first. pitch_accuracy/mistakes_count here are the
        LIVE recomputation (compute_session_stats), not the frozen stored column -- see
        "Accuracy formula versioning" near the top of this file. That keeps every row in
        this list on today's formula regardless of when the session actually happened, so
        the series never silently mixes two definitions. stats_version and
        pitch_accuracy_original are the raw stored values (never recomputed), there so the
        frontend can render a one-time "methodology updated" marker at the point in this
        chronological list where stats_version changes, instead of the recomputed numbers
        just jumping with no explanation.

        One compute_session_stats call per session (each doing its own pitch_data/mistakes
        queries) rather than a single batched query -- straightforward but O(n) round trips
        for a history of n sessions. Fine at the session counts a practice app actually
        accumulates; revisit if this list ever needs to scale past that."""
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

                    s.timing_drift_ms,

                    s.stats_version,
                    s.pitch_accuracy_original

                FROM sessions s

                LEFT JOIN sheets sh
                    ON s.sheet_id = sh.sheet_id

                WHERE s.ended_at IS NOT NULL

                ORDER BY s.started_at DESC
                """
            ).fetchall()

        history = []

        for row in rows:
            entry = dict(row)
            # Scoped exactly like GET /stats (Targeted Practice: its measures only).
            live = self.compute_scoped_session_stats(entry["session_id"])
            entry["pitch_accuracy"] = live["pitch_accuracy"]
            entry["mistakes_count"] = live["mistakes_count"]
            entry["notes_missed"] = live["notes_missed"]
            entry["notes_uncertain"] = live["notes_uncertain"]
            history.append(entry)

        return history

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
        # Scoped like GET /stats, so the stored figures match the result screen.
        stats = self.compute_scoped_session_stats(session_id)

        ended_at = utc_now_iso()

        with self.connect() as conn:
            conn.execute(
                """
                UPDATE sessions
                SET
                    ended_at=?,
                    pitch_accuracy=?,
                    timing_drift_ms=?,
                    mistakes_count=?,
                    stats_version=?
                WHERE session_id=?
                """,
                (
                    ended_at,
                    stats["pitch_accuracy"],
                    stats["timing_drift_ms"],
                    stats["mistakes_count"],
                    CURRENT_STATS_VERSION,
                    session_id,
                ),
            )

        stats["ended_at"] = ended_at

        return stats

    # ============================================================
    # MISSED NOTES
    # ============================================================

    def _note_time_windows(
        self,
        sheet: dict[str, Any],
        tempo: int,
    ) -> list[tuple[int, float, float]]:
        """Shared by missed_notes and uncertain_notes: each sounding (non-rest) note's own
        [start, stop) window, padded by MISSED_EARLY_SECONDS / MISSED_LATE_SECONDS (the same
        slack the live matcher gives a player running late or early) and clamped so the
        padding never crosses into a NEIGHBOURING note's own nominal window.

        MISSED_LATE_SECONDS (0.8s by default) is longer than plenty of real notes, so two
        adjacent notes sharing the same pitch (or close in time generally) would otherwise
        let the correctly, on-time played NEXT note's own readings satisfy the PREVIOUS
        note's padded window -- confirmed directly against a real session: an unpadded,
        unclamped window undercounted missed notes exactly this way.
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

        return windows

    def missed_notes(
        self,
        session_id: str,
        sheet: dict[str, Any],
        tempo: int,
        note_index_filter: Optional[set[int]] = None,
    ) -> set[int]:
        """Note indices (from the sheet, rests excluded) with NO pitch_data rows at all
        inside their own time window -- nothing was heard while that note was due, not even
        a low-confidence reading, as opposed to a note that was attempted but too quiet/brief
        to confidently judge (see note_results' STATS_MIN_FRAMES -- that case counts as
        attempted, not missed) or attempted with readings that never reached a trustworthy
        confidence at all (see uncertain_notes, just below).

        Every pitch_data row, at every confidence, is written whenever the pitch estimator
        returns anything at all (see main.py's hardware loop and PitchEstimator.estimate),
        so an empty (clamped) window really does mean silence throughout -- PROVIDED
        PITCH_MIN_RMS is set above the room's own noise floor (see settings.py); without it,
        ambient sound alone can register a low-confidence reading and make a genuinely
        skipped note look attempted instead. Calibrate PITCH_MIN_RMS with mic_test.py if
        "missed" undercounts.
        """
        windows = self._note_time_windows(sheet, tempo)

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

    def uncertain_notes(
        self,
        session_id: str,
        sheet: dict[str, Any],
        tempo: int,
        note_index_filter: Optional[set[int]] = None,
    ) -> set[int]:
        """Note indices that were attempted -- something landed in the note's own time
        window, so it is NOT in missed_notes -- but every reading in that window fell below
        STATS_MIN_CONFIDENCE, the same bar note_results requires before it will call a note
        correct or wrong. Today, before this existed, that gap note silently fell through
        both missed_notes and note_results and was counted as correct by omission in
        compute_session_stats (see that function's notes_correct comment, now updated) --
        the exact "musician reads silence as approval" failure mode this fixes.

        Deliberately the STRICT case only: ALL readings in the window below the bar, not
        merely too few of them above it. A note with, say, 2 confident (>=STATS_MIN_CONFIDENCE)
        readings but fewer than STATS_MIN_FRAMES (so still unjudged by note_results) does NOT
        qualify here and is NOT fixed by this method -- it remains counted as correct by
        omission, exactly as before. Flagged, not silently expanded past what was asked.

        Mutually exclusive with missed_notes by construction: missed_notes requires EVERY
        reading (if any) below PITCH_CONFIDENCE_MIN, and PITCH_CONFIDENCE_MIN <
        STATS_MIN_CONFIDENCE, so a note already counted as missed can never also land here --
        checked explicitly anyway (via the "frames existed in the window" requirement, since
        a missed note by definition has none) rather than relying on that inequality alone.

        A note whose window never happened yet because the session stopped early has no
        pitch_data rows in it either, so it falls to "no frames existed" below and is left
        alone, same as missed_notes leaves it to be counted as missed rather than invented a
        third state for it -- this method only ever adds detail to notes that were otherwise
        going to be silently miscounted as correct, never touches already-correct handling
        of a session that just didn't reach that far.
        """
        windows = self._note_time_windows(sheet, tempo)

        with self.connect() as conn:
            rows = conn.execute(
                "SELECT timestamp, confidence FROM pitch_data WHERE session_id=? ORDER BY timestamp",
                (session_id,),
            ).fetchall()

        timestamps = [float(r["timestamp"]) for r in rows]
        confidences = [float(r["confidence"]) for r in rows]

        uncertain: set[int] = set()

        for index, start, stop in windows:
            if note_index_filter is not None and index not in note_index_filter:
                continue

            lo = bisect_left(timestamps, start)
            hi = bisect_right(timestamps, stop)

            if lo == hi:
                continue  # no frames at all -- missed_notes' territory, not this method's.

            if all(c < STATS_MIN_CONFIDENCE for c in confidences[lo:hi]):
                uncertain.add(index)

        return uncertain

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

    def _note_frame_evidence(
        self,
        session_id: str,
        note_index_filter: Optional[set[int]] = None,
    ) -> dict[int, dict[str, Any]]:
        """Per note index (by the STORED pitch_data.note_index -- the same index the
        pitch_update carried to the frontend for that frame, see main.py's
        _build_pitch_messages): the |cents| of its readings at >= STATS_MIN_CONFIDENCE, and
        the live marking verdict replayed over its readings at >= NOTE_VERDICT_CONFIDENCE_MIN
        in arrival order (pitch_data.id, the order the frontend received them). One query,
        shared by note_results and insufficient_frame_notes so the two cannot drift."""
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
                SELECT note_index, cent_diff, confidence
                FROM pitch_data
                WHERE session_id=?
                  AND note_index IS NOT NULL
                  AND cent_diff IS NOT NULL
                  AND confidence >= ?
                  {filter_clause}
                ORDER BY id
                """,
                (
                    session_id,
                    min(STATS_MIN_CONFIDENCE, NOTE_VERDICT_CONFIDENCE_MIN),
                    *filter_params,
                ),
            ).fetchall()

        stats_cents: dict[int, list[float]] = {}
        verdict_cents: dict[int, list[float]] = {}

        for row in rows:
            index = int(row["note_index"])
            cents = float(row["cent_diff"])
            confidence = float(row["confidence"])

            if confidence >= STATS_MIN_CONFIDENCE:
                stats_cents.setdefault(index, []).append(abs(cents))
            if confidence >= NOTE_VERDICT_CONFIDENCE_MIN:
                verdict_cents.setdefault(index, []).append(cents)

        return {
            index: {
                "cents": stats_cents.get(index, []),
                "verdict": replay_note_verdict(verdict_cents.get(index, [])),
            }
            for index in set(stats_cents) | set(verdict_cents)
        }

    def note_results(
        self,
        session_id: str,
        note_index_filter: Optional[set[int]] = None,
        evidence: Optional[dict[int, dict[str, Any]]] = None,
    ) -> dict[int, dict[str, Any]]:
        """One verdict per note, from the pitch frames stored for the session (see the
        STATS_* settings at the top of this file). A note is "wrong" exactly when the live
        score marking would have painted it red (replay_note_verdict), however few readings
        it had. Otherwise it is judged only with at least STATS_MIN_FRAMES confident
        readings; notes with fewer (skipped, or too quiet to trust) are simply not judged.
        "verdict" is 'wrong', 'out_of_tune_high', 'out_of_tune_low' or 'correct'.
        evidence: an already-fetched _note_frame_evidence result, to skip the query."""
        if evidence is None:
            evidence = self._note_frame_evidence(session_id, note_index_filter)

        results: dict[int, dict[str, Any]] = {}

        for index, note_evidence in evidence.items():
            cents = note_evidence["cents"]
            live_verdict = note_evidence["verdict"]
            wrong = live_verdict == "wrong"

            if len(cents) < STATS_MIN_FRAMES and not wrong:
                continue

            # A note-level "mistake" means a genuinely WRONG note (see PITCH_WRONG_NOTE_CENTS),
            # not merely out of tune -- that softer case is surfaced separately (amber on the
            # score) but does not count against accuracy or drive the targeted-practice list.
            results[index] = {
                "frames": len(cents),
                "wrong_frames": sum(1 for c in cents if c > PITCH_WRONG_NOTE_CENTS),
                "wrong": wrong,
                "verdict": live_verdict or "correct",
                "avg_abs_cents": sum(cents) / len(cents) if cents else 0.0,
            }

        return results

    def insufficient_frame_notes(
        self,
        session_id: str,
        note_index_filter: Optional[set[int]] = None,
        evidence: Optional[dict[int, dict[str, Any]]] = None,
    ) -> set[int]:
        """Item 4 of the feedback-states follow-up: instrumentation only, does NOT affect
        pitch_accuracy. Note indices with SOME confident (>=STATS_MIN_CONFIDENCE) readings
        but fewer than STATS_MIN_FRAMES of them -- the one remaining case (distinct from
        uncertain_notes, which requires ALL readings below the confidence bar) where a note
        still counts as correct with no real evidence either way, at db.py's note_results
        "Notes with too few confident readings... are simply not judged" comment. Narrowing
        uncertain_notes to the strict all-below-threshold case rather than also covering this
        one was deliberate, not an oversight -- see uncertain_notes' own docstring -- but
        deliberately leaving a gap open is only defensible with a number attached, not
        asserted a priori. Exposed in stats as notes_insufficient_frames; whether it's common
        enough to also need excluding is a decision from real session data, not from this
        reasoning alone.

        Shares note_results' exact evidence (_note_frame_evidence) rather than a parallel
        query that could drift from it -- this counts the SAME per-note frame lists
        note_results itself discards via its own "continue" when there aren't enough. A note
        that met the wrong-note rule is judged (wrong) by note_results however few readings
        it has, so it is never insufficient."""
        if evidence is None:
            evidence = self._note_frame_evidence(session_id, note_index_filter)

        return {
            index
            for index, note_evidence in evidence.items()
            if 0 < len(note_evidence["cents"]) < STATS_MIN_FRAMES
            and note_evidence["verdict"] != "wrong"
        }

    def note_verdicts(
        self,
        session_id: str,
        sheet: Optional[dict[str, Any]] = None,
        tempo: Optional[int] = None,
        note_index_filter: Optional[set[int]] = None,
    ) -> dict[str, Any]:
        """The final per-note verdict for every note in scope -- the single source of truth
        for "wrong" that the accuracy figure, mistakes_count, difficult_measures, the coach
        text and the score repaint after a session (StatsResponse.note_verdicts) all use.

        Returns {"verdicts": {note_index: verdict}, "note_results": ..., "missed": set,
        "uncertain": set, "insufficient": set}, where verdict is one of 'missed',
        'uncertain', 'wrong', 'out_of_tune_high', 'out_of_tune_low', 'correct'. Each note
        gets exactly one; precedence (see compute_session_stats' PRECEDENCE GUARD):
        wrong > missed > uncertain > out of tune > correct. A note with too few readings
        to judge (insufficient) is 'correct', as it counts in the accuracy ratio."""
        session = None

        if sheet is None or tempo is None:
            session = self.get_session(session_id)
            if session is None:
                return {"verdicts": {}, "note_results": {}, "missed": set(),
                        "uncertain": set(), "insufficient": set()}
            if sheet is None:
                sheet = self.get_sheet(session["sheet_id"])
            if tempo is None:
                tempo = session["tempo"]

        evidence = self._note_frame_evidence(session_id, note_index_filter)
        results = self.note_results(session_id, note_index_filter, evidence)
        insufficient_raw = self.insufficient_frame_notes(session_id, note_index_filter, evidence)

        if sheet is None:
            # No sheet to define windows or scope: only the frame evidence is available.
            return {
                "verdicts": {i: r["verdict"] for i, r in results.items()},
                "note_results": results,
                "missed": set(),
                "uncertain": set(),
                "insufficient": insufficient_raw,
            }

        scope = self.notes_in_scope(sheet, note_index_filter)
        wrong = {i for i, r in results.items() if r["wrong"]} & scope
        missed = self.missed_notes(session_id, sheet, tempo, note_index_filter) - wrong
        uncertain = self.uncertain_notes(session_id, sheet, tempo, note_index_filter) - wrong - missed
        insufficient = insufficient_raw - wrong - missed

        verdicts: dict[int, str] = {}

        for index in scope:
            if index in wrong:
                verdicts[index] = "wrong"
            elif index in missed:
                verdicts[index] = "missed"
            elif index in uncertain:
                verdicts[index] = "uncertain"
            else:
                # Amber is not a mistake, so it does not need STATS_MIN_FRAMES readings:
                # report it whenever the live rule would have painted it.
                live = (evidence.get(index) or {}).get("verdict")
                verdicts[index] = live if live in ("out_of_tune_high", "out_of_tune_low") else "correct"

        return {
            "verdicts": verdicts,
            "note_results": results,
            "missed": missed,
            "uncertain": uncertain,
            "insufficient": insufficient,
        }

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
        notes_uncertain = 0
        notes_insufficient_frames = 0
        notes_correct: Optional[int] = None
        pitch_accuracy_lower_bound: Optional[float] = None
        pitch_accuracy_upper_bound: Optional[float] = None

        note_verdicts: Optional[dict[int, str]] = None

        if STATS_MODE != "frame" and sheet is not None:
            # One verdict per note, decided once in note_verdicts and reused for every
            # figure below (and returned, so the frontend repaints the score from it).
            verdict_info = self.note_verdicts(
                session_id,
                sheet,
                session["tempo"],
                note_index_filter,
            )
            note_results = verdict_info["note_results"]
            note_verdicts = verdict_info["verdicts"]

            # PRECEDENCE GUARD, found against a real session (tempo=93, heavily
            # misaligned), not hypothesized: missed_notes/uncertain_notes attribute a frame
            # by TIME-WINDOW overlap (any note_index at all counts), while note_results/
            # insufficient_frame_notes attribute by the STORED note_index COLUMN -- the
            # backend's own resolved index at frame-processing time (main.py), which can
            # legitimately disagree with a note's freshly-recomputed nominal window on a
            # session with enough timing drift. A real session had notes in BOTH missed
            # (nothing in their own time window) AND wrong/uncertain (frames elsewhere
            # tagged with that index) simultaneously -- 22 of them, one real case. That
            # overlap already existed before this change and was already wrong (silently
            # under-counting wrong_notes against missed), but it only started producing an
            # IMPOSSIBLE negative notes_correct once uncertain was also subtracted. This is a
            # pre-existing attribution-mechanism mismatch between two already-divergent
            # functions, not something introduced today -- flagged as its own finding, not
            # quietly patched over. The guard prevents the impossible output by giving every
            # index exactly ONE bucket, so the SAME index is never counted in more than one
            # of wrong/missed/uncertain/insufficient and notes_correct can never go negative.
            #
            # Order (applied inside note_verdicts): wrong > missed > uncertain > out of tune
            # > correct. WRONG wins over missed: a note with a confident wrong-note run under
            # its stored index was painted red during play (replay_note_verdict), and a mark
            # the musician saw must stay a counted mistake, not turn into "skipped" after the
            # session. (This was missed > wrong before the missed mark existed; it changed so
            # a red note can never be repainted grey.) Missed still wins over uncertain, and
            # a wrong note is never also uncertain (all readings in its time window below
            # STATS_MIN_CONFIDENCE), so it is never subtracted from scored_total AND counted
            # in wrong_notes at once.
            missed = verdict_info["missed"]
            uncertain = verdict_info["uncertain"]
            insufficient = verdict_info["insufficient"]

            notes_total = len(note_verdicts)
            notes_missed = len(missed)
            notes_uncertain = len(uncertain)
            notes_insufficient_frames = len(insufficient)
            notes_attempted = notes_total - notes_missed

            # Exactly the notes left red on the score once the frontend repaints from
            # note_verdicts. Also the mistake count in the fallback below: the raw mistakes
            # table logs every wrong reading at >= PITCH_CONFIDENCE_MIN, including notes that
            # were never painted red, so it must not be reported as the number of mistakes.
            wrong_notes = sum(1 for v in note_verdicts.values() if v == "wrong")
            mistakes_count = wrong_notes

            # If no note had enough confident readings to judge (very quiet playing, or a
            # register the detector is unsure about), keep the per-reading numbers computed
            # above rather than reporting a misleading 0 %. Same fallback if the sheet had
            # no notes at all to begin with.
            if note_results or notes_missed:

                # Uncertain notes (see uncertain_notes: attempted, but every reading too
                # unconfident to trust) are EXCLUDED from the accuracy ratio entirely --
                # neither correct nor wrong, removed from both the numerator and the
                # denominator -- rather than counted as correct by omission, which is what
                # happened before uncertain_notes existed (that silently inflated the
                # reported percentage; see this method's CHANGELOG note above
                # notes_uncertain's docstring reference in uncertain_notes). This is
                # DIFFERENT from how a missed note is treated: a missed note stays IN the
                # denominator and is subtracted from the numerator, i.e. still counts
                # against accuracy, unchanged from before -- only uncertain notes get the
                # exclude-from-both treatment, on purpose, per the explicit design request
                # behind this change.
                scored_total = notes_total - notes_uncertain

                notes_correct = scored_total - notes_missed - wrong_notes

                pitch_accuracy = (
                    notes_correct / scored_total if scored_total else 0.0
                )

                # Excluding uncertain notes removes the bias of counting them correct, but
                # introduces a different one: low confidence often comes from unstable,
                # breathy or clipped tone -- i.e. from exactly the notes most likely played
                # badly, so dropping them can also flatter the result. The "reported" figure
                # above is a point estimate between these two equally-defensible treatments
                # of the same missing evidence, not a ground truth:
                #   lower bound -- every uncertain note assumed WRONG (added to the
                #                  denominator-only side, same treatment as a missed note).
                #   upper bound -- every uncertain note assumed CORRECT (added to the
                #                  numerator too, the pre-v2 behavior, over the full total).
                # Both use the full notes_total as their denominator, not scored_total --
                # that's what makes them bounds on the SAME quantity "reported" estimates,
                # rather than ratios over a different population.
                pitch_accuracy_lower_bound = (
                    notes_correct / notes_total if notes_total else 0.0
                )
                pitch_accuracy_upper_bound = (
                    (notes_correct + notes_uncertain) / notes_total
                    if notes_total
                    else 0.0
                )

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
            "notes_uncertain": int(notes_uncertain),
            "notes_insufficient_frames": int(notes_insufficient_frames),
            # {note_index: 'wrong' | 'out_of_tune_high' | 'out_of_tune_low' | 'correct' |
            # 'missed' | 'uncertain'} for every note in scope; None in frame mode. The
            # frontend repaints the score from this when a session finishes.
            "note_verdicts": note_verdicts,
            "notes_correct": (
                int(notes_correct) if notes_correct is not None else None
            ),
            "pitch_accuracy_lower_bound": (
                float(pitch_accuracy_lower_bound)
                if pitch_accuracy_lower_bound is not None
                else None
            ),
            "pitch_accuracy_upper_bound": (
                float(pitch_accuracy_upper_bound)
                if pitch_accuracy_upper_bound is not None
                else None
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
        note_indices: Optional[set[int]] = None,
    ) -> list[dict[str, Any]]:
        """Newest logged mistake readings. The mistakes table logs every wrong reading at
        >= PITCH_CONFIDENCE_MIN, so pass note_indices (the notes whose verdict is 'wrong',
        see wrong_note_indices) to list only notes that were counted, and shown, as wrong."""

        if note_indices is not None and len(note_indices) == 0:
            return []

        filter_clause = ""
        filter_params: tuple[Any, ...] = ()

        if note_indices is not None:
            placeholders = ",".join("?" for _ in note_indices)
            filter_clause = f" AND note_index IN ({placeholders})"
            filter_params = tuple(note_indices)

        with self.connect() as conn:
            rows = conn.execute(
                f"""
                SELECT
                    note_index,
                    expected_freq,
                    actual_freq,
                    cent_diff,
                    error_type,
                    timestamp
                FROM mistakes
                WHERE session_id=?
                  {filter_clause}
                ORDER BY id DESC
                LIMIT ?
                """,
                (
                    session_id,
                    *filter_params,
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

            # Same verdicts as compute_session_stats (wrong wins over missed), so the
            # mistakes listed per measure add up to the notes counted (and shown) as wrong.
            # The list (and its order) is still the measures with wrong notes, ranked by
            # wrong notes; "missed" only adds how many notes in that measure were skipped.
            verdict_info = self.note_verdicts(session_id, sheet, session["tempo"])
            note_results = verdict_info["note_results"]

            missed_by_measure: dict[Any, int] = {}

            for index in verdict_info["missed"]:
                measure = note_to_measure.get(index, None)
                key = measure if measure is not None else "unknown"
                missed_by_measure[key] = missed_by_measure.get(key, 0) + 1

            for index, verdict in sorted(verdict_info["verdicts"].items()):
                if verdict != "wrong":
                    continue

                result = note_results[index]

                measure = note_to_measure.get(index, None)
                key = measure if measure is not None else "unknown"

                item = by_measure.setdefault(
                    key,
                    {
                        "measure": key,
                        "mistakes": 0,
                        "missed": missed_by_measure.get(key, 0),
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


def wrong_note_indices(stats: dict[str, Any]) -> Optional[set[int]]:
    """Note indices counted (and shown) as wrong in compute_session_stats' result, for
    get_recent_mistakes(note_indices=...). None in frame mode (no per-note verdicts)."""
    verdicts = stats.get("note_verdicts")

    if verdicts is None:
        return None

    return {int(index) for index, verdict in verdicts.items() if verdict == "wrong"}