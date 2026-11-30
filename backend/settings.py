from __future__ import annotations

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.getenv("MAISTRO_DATA_DIR", BASE_DIR / "data"))
UPLOAD_DIR = Path(os.getenv("MAISTRO_UPLOAD_DIR", DATA_DIR / "uploads"))
SHEET_DIR = Path(os.getenv("MAISTRO_SHEET_DIR", DATA_DIR / "sheets"))
DB_PATH = Path(os.getenv("MAISTRO_DB_PATH", DATA_DIR / "maistro.db"))
MODEL_DIR = Path(os.getenv("MAISTRO_MODEL_DIR", BASE_DIR / "models"))
CREPE_TFLITE_PATH = Path(os.getenv("MAISTRO_CREPE_TFLITE", MODEL_DIR / "crepe.tflite"))

# browser = frontend sends audio frames over WebSocket.
# hardware = Raspberry Pi captures I2S mic through sounddevice/ALSA and pushes pitch updates to frontend.
AUDIO_SOURCE = os.getenv("MAISTRO_AUDIO_SOURCE", "browser").lower().strip()
AUDIO_DEVICE = os.getenv("MAISTRO_AUDIO_DEVICE", "") or None
AUDIO_SAMPLE_RATE = int(os.getenv("MAISTRO_AUDIO_SAMPLE_RATE", "48000"))
PITCH_SAMPLE_RATE = int(os.getenv("MAISTRO_PITCH_SAMPLE_RATE", "16000"))
PITCH_FRAME_MS = int(os.getenv("MAISTRO_PITCH_FRAME_MS", "25"))
PITCH_TOLERANCE_CENTS = float(os.getenv("MAISTRO_PITCH_TOLERANCE_CENTS", "50"))

# Second pitch boundary, for a milder "right note, tune it" verdict rather than a flat
# correct/wrong split. |cents| <= PITCH_TOLERANCE_CENTS is in tune (no mark). Between that
# and PITCH_WRONG_NOTE_CENTS is the SAME note, played out of tune (amber). Beyond
# PITCH_WRONG_NOTE_CENTS is treated as a different note entirely (red) -- 100 cents is one
# semitone, the distance to the next note, so this is a musically meaningful line, not an
# arbitrary one. It also widens the hardware source's own note-matching tolerance (see
# TimingTolerantMatcher in main.py): a note played out of tune must still be recognised as
# THAT note for timing/attribution purposes, not treated as some other, unrelated pitch.
PITCH_WRONG_NOTE_CENTS = float(os.getenv("MAISTRO_PITCH_WRONG_NOTE_CENTS", "100"))

# ---- The four confidence/frame-count thresholds ---------------------------------------
# Four different numbers gate four different things, in three different files, and they
# are NOT the same value on purpose -- documented here, the one place a panelist (or
# anyone else wondering "why these numbers") would look first, rather than only in chat.
# Honest answer on provenance: all four were chosen empirically against real playing
# sessions during development (see db.py's module docstring and the session referenced in
# Controls.jsx's NOTE_VERDICT_CONSECUTIVE_WRONG comment) -- a sensitivity analysis (how
# much the reported accuracy or the live marks change as each one moves) has NOT been run.
# That is a real gap, not a hedge: the four numbers below are a place to start that
# analysis, not a conclusion of one.
#
#   PITCH_CONFIDENCE_MIN = 0.30 (this file)
#     Gates whether a single wrong_note FRAME becomes a live 'mistake' message/DB row
#     (main.py) and whether a frame counts at all toward db.py's missed_notes (a note is
#     "missed" only once nothing in its window clears even this bar -- the lowest of the
#     four, deliberately: "was ANYTHING real heard here" should be an easy bar to clear).
#
#   STATS_MIN_CONFIDENCE = 0.6 (db.py)
#     Gates whether a frame counts toward a NOTE's accuracy verdict (note_results) or
#     toward uncertain_notes' "every reading too unconfident to trust" check. This is the
#     number that actually drives the reported pitch_accuracy percentage -- not
#     PITCH_CONFIDENCE_MIN above, a mix-up worth naming explicitly since it is the easy one
#     to make reading this code for the first time.
#
#   STATS_MIN_FRAMES = 4 (db.py)
#     A note needs at least this many STATS_MIN_CONFIDENCE-or-better readings before
#     note_results will call it correct or wrong at all -- below this, a note with SOME
#     confident readings still counts as correct by omission (db.py's
#     insufficient_frame_notes instruments how often this actually happens; it does not
#     yet affect the ratio -- see that function's docstring).
#
#   NOTE_VERDICT_CONFIDENCE_MIN = 0.7 (frontend/src/components/Controls.jsx)
#     Gates whether a LIVE frame counts toward the on-score red/amber marking a musician
#     sees DURING practice -- the strictest of the four, deliberately: a mark painted on
#     the score and then found wrong would undermine the whole feature, more than a
#     delayed mark would. Lives in the frontend, not here, because it governs a live
#     per-frame UI decision, not anything persisted -- documented here anyway, since "why
#     are there three different confidence numbers" is one question, not three.
#
#     Because this live gate (0.7) is STRICTER than the stats gate (0.6), a note can be
#     marked 'uncertain' on the score in real time (every live frame below 0.7) while still
#     counting as CORRECT in the end-of-session result (it had readings between 0.6 and
#     0.7, enough for STATS_MIN_CONFIDENCE but not for NOTE_VERDICT_CONFIDENCE_MIN). This is
#     a real, visible disagreement between the live and post-hoc paths, not a contradiction
#     to resolve -- they are answering different questions ("should I paint something on
#     the score right now" vs. "did this note, on the whole, count as correct") with
#     different costs for being wrong, so a different bar for each is intentional.
PITCH_CONFIDENCE_MIN = float(os.getenv("MAISTRO_PITCH_CONFIDENCE_MIN", "0.30"))

# The browser audio source now streams much smaller chunks than
# before (256-512 samples / ~5-10ms per AudioWorklet frame, down from
# ScriptProcessorNode's 2048/~43ms) so the mark can be decided sooner.
# _estimate_yin needs at least 40ms of audio to produce a stable
# estimate, so the backend keeps a rolling buffer of recent samples
# per connection and runs inference on the trailing window of this
# many milliseconds every time a new chunk arrives, instead of
# analyzing each small chunk in isolation (which would mean padding
# it mostly with silence — see practice_ws's rolling buffer). Kept
# comfortably above the 40ms floor so estimate() is never analyzing a
# padded window in steady state.
PITCH_ANALYSIS_WINDOW_MS = int(
    os.getenv("MAISTRO_PITCH_ANALYSIS_WINDOW_MS", "45")
)

# ---- Hardware (I2S microphone on the Pi) audio source --------------------
# Analysis window for the hardware source. The default is one streamer block
# (PITCH_FRAME_MS, 25 ms), i.e. the behaviour before this setting existed.
# CREPE's native input is 64 ms, so a short window is zero padded. In synthetic tests
# (clean harmonic tones, no real instrument) a 25 ms window gave the fewest false
# mistakes on a played-through score, while 45-64 ms was steadier on held notes but
# smeared note changes. Neither was clearly better, so judge it on real playing:
#     MAISTRO_PITCH_HARDWARE_WINDOW_MS=45     (or 64)
PITCH_HARDWARE_WINDOW_MS = int(
    os.getenv("MAISTRO_PITCH_HARDWARE_WINDOW_MS", str(PITCH_FRAME_MS))
)

# Extra delay between the sound and the moment the backend sees it (ALSA buffer,
# thread wake-up, inference). The window-centre correction is applied automatically;
# this only adds a hand-tuned offset for the rest. 0 is a fine start.
PITCH_HARDWARE_LATENCY_MS = float(os.getenv("MAISTRO_PITCH_HARDWARE_LATENCY_MS", "0"))

# Which I2S slot carries the microphone: 0 = left (SEL pin to GND / unconnected),
# 1 = right (SEL pin to 3.3 V). mic_test.py reports which channel is live.
AUDIO_CHANNEL = int(os.getenv("MAISTRO_AUDIO_CHANNEL", "0"))

# Keep the microphone stream open for the whole life of the backend. Opening the
# I2S capture device can produce a startup thump/DC step, so it must not happen
# in the middle of a practice session.
AUDIO_KEEP_OPEN = os.getenv("MAISTRO_AUDIO_KEEP_OPEN", "1").strip().lower() in ("1", "true", "yes")

# Optional silence gate for the hardware source (RMS of the analysis window,
# full scale = 1.0). 0 disables it. Calibrate with mic_test.py: choose a value
# between the room-noise level and the level of a quiet note.
PITCH_MIN_RMS = float(os.getenv("MAISTRO_PITCH_MIN_RMS", "0"))

# Opt-in per-frame logging for verifying frontend/backend note-index
# alignment (frontend-supplied note_index vs. what the backend
# actually resolved, plus the frontend->backend arrival delay). Off
# by default — this is a manual-testing aid, not a production log.
DEBUG_PITCH_ALIGNMENT = os.getenv(
    "MAISTRO_DEBUG_PITCH_ALIGNMENT", "0"
).strip().lower() in ("1", "true", "yes")

# Audiveris can run either locally through CLI or remotely through a laptop OMR microservice.
AUDIVERIS_CMD = os.getenv("AUDIVERIS_CMD", "Audiveris")
AUDIVERIS_TIMEOUT_SECONDS = int(os.getenv("AUDIVERIS_TIMEOUT_SECONDS", "180"))
OMR_SERVICE_URL = os.getenv("OMR_SERVICE_URL", "").strip()

MAX_UPLOAD_BYTES = int(os.getenv("MAISTRO_MAX_UPLOAD_BYTES", str(10 * 1024 * 1024)))
CORS_ALLOW_ORIGINS = [x.strip() for x in os.getenv("MAISTRO_CORS_ALLOW_ORIGINS", "*").split(",") if x.strip()]

# ---- AI Practice Coach (post-session, optional) -----------------------------------------
# MAIstro's backend acts as an MCP client: it connects to the MAIstro MCP server, lets a local
# LLM (Ollama on the laptop) call its tools, and shows the resulting practice plan on the
# Practice Result screen. If Ollama is not configured or fails, the rule-based plan is shown.
COACH_ENABLED = os.getenv("MAISTRO_COACH_ENABLED", "1").strip().lower() in ("1", "true", "yes")
OLLAMA_URL = os.getenv("MAISTRO_OLLAMA_URL", "").strip().rstrip("/")   # e.g. http://192.168.100.9:11434
OLLAMA_MODEL = os.getenv("MAISTRO_OLLAMA_MODEL", "qwen2.5:3b").strip()
MCP_URL = os.getenv("MAISTRO_MCP_URL", "http://mcp:8001/mcp").strip()   # compose service name
COACH_TIMEOUT_SECONDS = float(os.getenv("MAISTRO_COACH_TIMEOUT_SECONDS", "150"))
COACH_MAX_TOOL_ROUNDS = int(os.getenv("MAISTRO_COACH_MAX_TOOL_ROUNDS", "3"))

for directory in (DATA_DIR, UPLOAD_DIR, SHEET_DIR, MODEL_DIR):
    directory.mkdir(parents=True, exist_ok=True)
