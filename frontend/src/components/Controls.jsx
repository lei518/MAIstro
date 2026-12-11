import { useEffect, useMemo, useRef, useState } from 'react';
import PracticeProgress from './PracticeProgress.jsx';
import {
  buildScoreTimeline,
  buildTargetedTimeline,
  getScoreStateAtBeat,
  resolvePracticeSegments,
} from '../utils/scoreTimeline.js';
import {
  endSession,
  getStats,
  openPracticeSocket,
  startSession,
  uploadSheet,
} from '../api/client.js';
import { useMaistroStore } from '../store.js';
import { getInstrument, getTuningHint } from '../constants/instruments.js';
import {
  NOTE_VERDICT_CONFIDENCE_MIN,
  NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE,
  NOTE_VERDICT_CONSECUTIVE_WRONG,
  PITCH_TOLERANCE_CENTS,
  applyVerdictThresholds,
} from '../constants/pitchThresholds.js';
import { getPlaybackPosition } from '../utils/playbackPosition.js';
import { registerAudioClock } from '../utils/audioClock.js';
import { waitForElementMapReady } from '../utils/elementMapReadiness.js';
import { usePracticeClock } from '../hooks/usePracticeClock.js';
import { useAutoFinish } from '../hooks/useAutoFinish.js';
import Popover from './Popover.jsx';
import InstrumentPicker from './InstrumentPicker.jsx';
import PracticeResultModal from './PracticeResultModal.jsx';
import PitchMeter from './PitchMeter.jsx';
import { PITCH_STATE_GLYPHS } from './PitchGlyphs.jsx';
import {
  getWrittenNote,
  getPitchState,
  PITCH_STATE_CLASSES,
  pct,
  hz,
  cents,
} from '../utils/pitchDisplay.js';

let micContext = null;
let micStream = null;
let processor = null;
let source = null;
let activeSocket = null;
let clickContext = null;
let practiceClockGeneration = 0;

// Opt-in verification aid for the frontend/backend note-alignment
// fix — logs the note_index/elapsedBeats attached to each outgoing
// mic frame. Off by default; set VITE_DEBUG_PITCH_ALIGNMENT=1 (and
// the matching MAISTRO_DEBUG_PITCH_ALIGNMENT=1 on the backend) to
// compare frontend and backend logs side by side during manual
// testing.
const DEBUG_PITCH_ALIGNMENT =
  import.meta.env.VITE_DEBUG_PITCH_ALIGNMENT === '1';

const practiceTimerIds = new Set();
const scheduledClickNodes = new Set();

// The metronome schedules many discrete per-beat timers (one per
// beat, via schedulePracticeEvent below), unlike reference playback
// which only has a single end-of-piece timer. To pause correctly,
// every pending timer's remaining time needs to be tracked so it
// can be cancelled and precisely rescheduled on resume.
const scheduledMetronomeEvents = new Map(); // timerId -> { eventName, detail, deadlineMs, generation }
let metronomeLoopPausedEvents = null; // [{ eventName, detail, remainingMs, generation }] while paused

// Gates the mic -> WebSocket audio stream during a practice pause,
// so the backend doesn't keep receiving (and scoring) audio frames
// while the musician isn't actually meant to be playing.
let micStreamPaused = false;

// ------------------------------------------------------------------
// Per-note wrong-verdict detection — real-time marking
//
// A written note only ever gets *marked* when it's played wrong —
// see index.css / ScoreViewer.jsx applyNoteVerdicts, no color is
// applied for a correct note — so this only needs to decide "wrong,
// now" as fast as possible; it never needs to decide "correct."
// Waiting for a majority across a whole note's frames made the mark
// structurally late by up to one note duration (500ms on a quarter
// note at 120 BPM). Instead this tracks a running count of
// CONSECUTIVE wrong frames per note_index and marks the note the
// moment that streak crosses NOTE_VERDICT_CONSECUTIVE_WRONG frames.
// A single qualifying correct frame resets the streak (it does not
// clear an already-sticky wrong mark — see the sticky check below).
//
// Painting is dispatched here as a plain window CustomEvent
// ('maistro:note-verdict', matching the existing maistro:* event
// pattern already used for practice-start/beat/etc.) rather than
// through the Zustand store's reactive subscription, so a decided
// verdict reaches ScoreViewer's cached SVG element map directly and
// imperatively — no React re-render is on the critical path. The
// verdict is still written to the store (setNoteVerdict) purely for
// persistence: surviving OSMD re-renders/resizes and remaining
// visible after the session ends.
// ------------------------------------------------------------------

// Raised from 0.5 alongside dropping NOTE_VERDICT_CONSECUTIVE_WRONG
// from 2 to 1 (see below): with only one frame's worth of evidence
// instead of two, there's no redundancy left to filter out a noisy
// single reading, so the frame itself has to be a stronger signal to
// qualify. 0.7 keeps most genuinely-wrong real playing (see the
// diagnostic session mentioned below) while cutting the weaker,
// more YIN-ambiguous end of the confidence range that used to be
// caught by requiring a second consecutive frame to agree.
//
// Moved to constants/pitchThresholds.js (same value, imported below)
// so the feedback-redesign presentation layer (PitchMeter, the live
// status region) reads this exact number instead of guessing its own
// copy. This file imports it like everything else that needs it; the
// value itself comes from backend/settings.py at session start.

// Raised back to 2 (from 1) for the hardware (Raspberry Pi I2S mic) audio
// source. The 1-frame rule was tuned for the browser's AudioWorkletNode
// capture at ~5-10ms/frame; the hardware source delivers a slower rolling-
// window reading (see PITCH_HARDWARE_WINDOW_MS in backend/settings.py) that
// covers more time per frame, so a single frame is more likely to land on
// an attack transient. A real hardware playing session confirmed this in
// practice (see the session behind this change): most red marks were a
// single stray reading on an otherwise in-tune note (e.g. 1/38 confident
// readings wrong) while the practice result's majority-vote scoring
// correctly excluded them. The 2 genuinely wrong notes in that same
// session had 10/10 and 20/23 wrong readings, comfortably clearing 2
// consecutive frames. This still lands well under a note's duration; it
// is one extra frame's worth of confirmation, not a different algorithm.
//
// The practice result now scores a note as wrong by this SAME rule (backend
// db.py replay_note_verdict), so a note painted red always counts as a
// mistake. NOTE_VERDICT_CONSECUTIVE_WRONG and the separate amber count
// NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE are owned by backend/settings.py and
// arrive with the session-start response (see applyVerdictThresholds in
// constants/pitchThresholds.js, imported above).

let noteFrameStreaks = {}; // { [noteIndex]: { outOfTune, wrongNote } consecutive-frame counts }

// Hypothesis-4 diagnostic (frame-count starvation on short notes):
// tallies every incoming frame per note_index — not just the ones
// that reach a verdict — so a short/fast note that never
// accumulates NOTE_VERDICT_CONSECUTIVE_WRONG qualifying frames is
// still visible in the log even though it never gets marked. Logged
// as one summary line per note (when the cursor moves off it), not
// per frame, so it stays cheap; gated behind DEBUG_PITCH_ALIGNMENT
// since it's still a log line per note at whatever tempo the piece
// runs at.
let noteFrameCounters = {}; // { [noteIndex]: { total, qualifying, rejectedConfidence, maxStreak } }
let lastTalliedNoteIndex = null;

function logNoteFrameSummary(noteIndex) {
  if (!DEBUG_PITCH_ALIGNMENT) return;

  const stats = noteFrameCounters[noteIndex];

  if (!stats) return;

  console.debug(
    `[align] note_index=${noteIndex} frames total=${stats.total} ` +
    `qualifying=${stats.qualifying} rejected_by_confidence=${stats.rejectedConfidence} ` +
    `max_wrong_streak=${stats.maxStreak}`,
  );
}

// Part B ("the first bar is worse than the rest") needs latency
// samples split by whether they landed in the piece's opening
// measure — using the sheet's own lowest measure number rather than
// a hardcoded 1, since a pickup/anacrusis measure can be numbered 0.
function isNoteInFirstBar(noteIndex) {
  const notes = useMaistroStore.getState().sheet?.notes;

  if (!Array.isArray(notes) || !notes[noteIndex]) return false;

  const measure = notes[noteIndex].measure;

  if (measure == null) return false;

  let firstMeasure = Infinity;

  for (const note of notes) {
    if (note.measure != null && note.measure < firstMeasure) {
      firstMeasure = note.measure;
    }
  }

  return measure === firstMeasure;
}

// ------------------------------------------------------------------
// Rate-limited UI state updates
//
// pitch_update arrives ~40 times a second, and during a wrong note every wrong reading also brings a
// 'mistake' message (~80 messages/s). Putting each one into the store re-renders this large component
// (and everything that reads the store) every time. On a Raspberry Pi that saturates the browser's main
// thread, so messages queue up and EVERYTHING waits behind them, including painting a wrong note red.
//
// recordNoteVerdictFrame still sees every single frame (it is cheap and decides the red marks); only
// the React state that feeds the live-pitch panel and the recent-issues list is limited to ~10 updates
// per second.
// ------------------------------------------------------------------

const UI_UPDATE_INTERVAL_MS = 100;

let pendingLatestPitch = null;
let pendingMistakes = [];
let uiFlushTimerId = null;

function queueUiUpdate(update, applyLatestPitch, applyMistake) {
  if (update.pitch) pendingLatestPitch = update.pitch;

  if (update.mistake) {
    pendingMistakes.push(update.mistake);

    if (pendingMistakes.length > 50) {
      pendingMistakes = pendingMistakes.slice(-50);
    }
  }

  if (uiFlushTimerId !== null) return;

  uiFlushTimerId = window.setTimeout(() => {
    uiFlushTimerId = null;

    const pitch = pendingLatestPitch;
    const mistakes = pendingMistakes;

    pendingLatestPitch = null;
    pendingMistakes = [];

    // Oldest first, so the newest mistake ends up at the top of the list.
    mistakes.forEach(applyMistake);

    if (pitch) applyLatestPitch(pitch);
  }, UI_UPDATE_INTERVAL_MS);
}

function cancelQueuedUiUpdates() {
  if (uiFlushTimerId !== null) {
    window.clearTimeout(uiFlushTimerId);
    uiFlushTimerId = null;
  }

  pendingLatestPitch = null;
  pendingMistakes = [];
}

// Feedback-states work, item 1: tier order for the sticky "worst tier
// wins, never downgrades, never re-decides within the same tier"
// invariant. Strictly increasing only -- a note once decided only
// ever moves to a HIGHER number, matching the original single-tier
// version of this rule (which only ever moved toward 'wrong'). Both
// out-of-tune directions share one tier so a wavering direction on an
// already-decided note doesn't flip-flop the store/paint every frame
// -- same anti-flicker reasoning the original design had for the
// amber/red split, just extended to cover the new third value at
// that tier. 'uncertain' sits below both real verdicts (see
// finalizeUncertainVerdict) so it can fill the gap when nothing else
// ever fired, but never overwrites a real one decided either before
// or after it. 'missed' (nothing heard while the note was due) is only
// ever painted on finish, from the backend's final verdicts (see
// reconcileNoteVerdicts) -- the live stream can't know a note was
// missed until its window plus the late allowance has passed. It sits
// just below 'wrong', so a missed mark can never overwrite a red one.
function verdictTier(verdict) {
  switch (verdict) {
    case 'wrong':
      return 4;
    case 'missed':
      return 3;
    case 'out_of_tune_high':
    case 'out_of_tune_low':
      return 2;
    case 'uncertain':
      return 1;
    default:
      return 0;
  }
}

// Feedback-states work, item 2 (uncertain): called once a note's
// window has effectively elapsed from the live stream's perspective
// -- either the playback cursor has moved to the next note index, or
// practice has stopped outright (see recordNoteVerdictFrame's
// transition check and onEnd below). Marks 'uncertain' only when
// frames existed for this note (counters.total > 0 -- otherwise
// nothing was heard at all, which is backend missed_notes'
// territory, not this) AND every single one of them was rejected for
// low confidence (counters.qualifying === 0) AND no real verdict
// already exists. A rest, silence before the musician starts, or a
// note never reached all have counters.total === 0 (no frames ever
// landed in that window), so they fall through untouched -- no
// special-casing needed for any of the three beyond this one check.
function finalizeUncertainVerdict(noteIndex) {
  if (noteIndex == null) return;

  const counters = noteFrameCounters[noteIndex];

  if (!counters || counters.total === 0 || counters.qualifying > 0) {
    return;
  }

  const { noteVerdicts, setNoteVerdict } = useMaistroStore.getState();

  if (verdictTier('uncertain') <= verdictTier(noteVerdicts[noteIndex])) {
    return;
  }

  setNoteVerdict(noteIndex, 'uncertain');

  window.dispatchEvent(
    new CustomEvent('maistro:note-verdict', {
      detail: {
        noteIndex,
        verdict: 'uncertain',
        // No single frame's capture time anchors this decision (it's
        // decided from the ABSENCE of a confident reading across a
        // whole window, not from one frame crossing a streak
        // threshold), so there's nothing meaningful to measure
        // capture-to-paint latency against -- flushPendingVerdictPaints
        // already skips latency recording whenever this isn't a
        // number, which keeps 'uncertain' out of the wrong/out-of-tune
        // latency samples rather than polluting them with an unrelated
        // zero.
        decidedAtMs: null,
        isFirstBar: isNoteInFirstBar(noteIndex),
      },
    }),
  );
}

// Final verdicts that leave a mark on the score. 'correct' is never painted.
// 'missed' is painted only here, on finish (grey hollow notehead + ring
// glyph, see index.css), never during live play.
const PAINTED_FINAL_VERDICTS = new Set([
  'wrong',
  'missed',
  'out_of_tune_high',
  'out_of_tune_low',
  'uncertain',
]);

// When a session finishes, repaint the score from the practice result's
// note_verdicts (GET /stats, see backend db.py note_verdicts) through the same
// setNoteVerdict + maistro:note-verdict path the live marking uses, so the
// marks left on the score are exactly the notes the result counted: red ==
// mistakes_count. The live marks use the same rule and thresholds, so this
// normally changes nothing; it settles the few notes where the result knows
// more than the live stream did (a note with nothing heard in its own time
// window is marked 'missed'; a Targeted Practice session is only judged on its
// selected measures; 'uncertain' is judged on the result's confidence bar).
// Not sticky in general -- the final verdict replaces whatever was painted
// live -- except that a red mark is never replaced by a missed one: the
// backend already ranks wrong above missed, and verdictTier is checked here
// too so the score can't show it otherwise.
// note_verdicts is null in the backend's frame mode, which has no per-note
// verdicts, so the live marks are kept as they are then.
function reconcileNoteVerdicts(finalVerdicts) {
  if (!finalVerdicts) return;

  const { noteVerdicts, setNoteVerdict } = useMaistroStore.getState();

  const keys = new Set([
    ...Object.keys(noteVerdicts),
    ...Object.keys(finalVerdicts),
  ]);

  keys.forEach((key) => {
    const finalVerdict = finalVerdicts[key];
    let next = PAINTED_FINAL_VERDICTS.has(finalVerdict)
      ? finalVerdict
      : null;

    if (
      next === 'missed' &&
      verdictTier(noteVerdicts[key]) > verdictTier('missed')
    ) {
      next = noteVerdicts[key];
    }

    if ((noteVerdicts[key] ?? null) === next) return;

    const noteIndex = Number(key);

    setNoteVerdict(noteIndex, next);

    window.dispatchEvent(
      new CustomEvent('maistro:note-verdict', {
        detail: {
          noteIndex,
          // null clears the mark (see ScoreViewer flushPendingVerdictPaints).
          verdict: next,
          // Not a live decision: keep it out of the latency samples.
          decidedAtMs: null,
          isFirstBar: isNoteInFirstBar(noteIndex),
        },
      }),
    );
  });
}

function recordNoteVerdictFrame(msg) {
  const noteIndex = msg.note_index;

  if (DEBUG_PITCH_ALIGNMENT) {
    // The four-way comparison the alignment diagnostic needs:
    // frontend cursor position right now (getPlaybackPosition — note
    // this is the CURRENT value, a few ms newer than what was
    // actually attached to this specific frame when it was sent, but
    // close enough at ~40 frames/sec to eyeball agreement) vs. what
    // the backend echoed back as its resolved note_index for this
    // frame. Whether the SVG lookup for it succeeded is logged
    // separately, in ScoreViewer.jsx's flushPendingVerdictPaints,
    // since only that component has the element map.
    console.debug(
      '[align] frontend_now=%s backend_resolved=%s streak=%d',
      getPlaybackPosition().noteIndex,
      noteIndex,
      noteFrameStreaks[noteIndex]?.wrongNote || 0,
    );
  }

  if (noteIndex !== lastTalliedNoteIndex) {
    if (lastTalliedNoteIndex !== null) {
      logNoteFrameSummary(lastTalliedNoteIndex);
      finalizeUncertainVerdict(lastTalliedNoteIndex);
    }

    lastTalliedNoteIndex = noteIndex;
  }

  // note_index is null on a rest or past the end of the piece —
  // nothing to score.
  if (noteIndex == null) return;

  const counters =
    noteFrameCounters[noteIndex] || {
      total: 0,
      qualifying: 0,
      rejectedConfidence: 0,
      maxStreak: 0,
    };

  counters.total += 1;
  noteFrameCounters[noteIndex] = counters;

  // is_correct is only meaningful once the backend has an expected
  // frequency to compare against.
  if (typeof msg.is_correct !== 'boolean') return;

  if (
    typeof msg.confidence !== 'number' ||
    msg.confidence < NOTE_VERDICT_CONFIDENCE_MIN
  ) {
    counters.rejectedConfidence += 1;
    return;
  }

  counters.qualifying += 1;

  // pitch_severity ('in_tune' | 'out_of_tune' | 'wrong_note') is the primary signal; the
  // is_correct boolean is kept on the message purely for backward compatibility (older
  // recordings, anything else still reading only that field) and maps onto 'in_tune'.
  const severity =
    msg.pitch_severity ||
    (msg.is_correct ? 'in_tune' : 'wrong_note');

  if (severity === 'in_tune') {
    noteFrameStreaks[noteIndex] = { outOfTune: 0, wrongNote: 0 };
    return;
  }

  const prev =
    noteFrameStreaks[noteIndex] || { outOfTune: 0, wrongNote: 0 };

  // Both tiers count as "not in tune" for the amber streak; only 'wrong_note' frames
  // count toward the (separate, stricter) red streak. An out-of-tune frame does not
  // reset the red streak — it is a milder reading, not evidence the wrong-note streak
  // was wrong — so a couple of readings that wobble between the two tiers still confirm
  // whichever tier keeps recurring, rather than resetting each other to zero.
  const streak = {
    outOfTune: prev.outOfTune + 1,
    wrongNote:
      severity === 'wrong_note' ? prev.wrongNote + 1 : prev.wrongNote,
  };

  noteFrameStreaks[noteIndex] = streak;
  counters.maxStreak = Math.max(counters.maxStreak, streak.wrongNote);

  const qualifiesWrong =
    streak.wrongNote >= NOTE_VERDICT_CONSECUTIVE_WRONG;

  const qualifiesOutOfTune =
    streak.outOfTune >= NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE;

  if (!qualifiesWrong && !qualifiesOutOfTune) return;

  // Feedback-states item 1: direction is the actionable half of
  // out-of-tune feedback. pitch_direction is already on every
  // non-in-tune pitch_update (see main.py) -- this is the only place
  // that was ever missing. Same amber ink for both; the glyph
  // overlay's triangle direction (ScoreViewer.jsx) is the only new
  // distinguishing signal, which keeps this colorblind-safe for free.
  const verdict = qualifiesWrong
    ? 'wrong'
    : msg.pitch_direction === 'low'
      ? 'out_of_tune_low'
      : 'out_of_tune_high';

  const { noteVerdicts, setNoteVerdict } =
    useMaistroStore.getState();

  const current = noteVerdicts[noteIndex];

  // Sticky marking, worst TIER wins -- see verdictTier's comment.
  if (verdictTier(verdict) <= verdictTier(current)) return;

  setNoteVerdict(noteIndex, verdict);

  window.dispatchEvent(
    new CustomEvent('maistro:note-verdict', {
      detail: {
        noteIndex,
        verdict,
        // True end-to-end capture time, echoed straight back from
        // the backend (see main.py's pitch_update "captured_at_ms")
        // — the same value this component attached to the outgoing
        // audio_frame in startBrowserMic. Anchoring the latency
        // measurement here, not at WS-message-receive time, is what
        // makes it "capture to paint" rather than just "backend
        // round-trip to paint."
        decidedAtMs: msg.captured_at_ms,
        isFirstBar: isNoteInFirstBar(noteIndex),
      },
    }),
  );
}

// ------------------------------------------------------------------
// Reference playback engine
//
// Plays the uploaded sheet back as sine tones so the musician can
// hear it as a reference. Reuses the same AudioContext as the
// metronome (clickContext) and drives the existing OSMD cursor by
// dispatching the same maistro:practice-* window events that a real
// practice session fires. See onStartPlayback / stopPlayback below.
// ------------------------------------------------------------------

let playbackGeneration = 0;

const playbackTimerIds = new Set();
const scheduledPlaybackNodes = new Set();

// Set by onStartPlayback so the scheduled score-complete timer can
// flip the store's isPlaying flag back off when the piece ends.
let onPlaybackEnded = null;

// The "end of piece" timer runs on the wall clock (setTimeout), not
// the AudioContext clock, so pausing the AudioContext alone doesn't
// pause it. These track it separately so pause/resume can suspend
// and precisely reschedule just this one timer.
let playbackEndTimerId = null;
let playbackEndDeadlineMs = null;
let playbackRemainingEndMs = null;

function playTone(frequency, startTime, durationSeconds) {
  if (!clickContext || !frequency || frequency <= 0) return;

  const safeStart = Math.max(
    startTime,
    clickContext.currentTime,
  );

  // Keep a hair of gap between notes so repeated pitches are
  // audibly re-articulated rather than blurring together.
  const sustain = Math.max(
    0.05,
    durationSeconds - 0.04,
  );

  const oscillator = clickContext.createOscillator();
  const gain = clickContext.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(
    frequency,
    safeStart,
  );

  // Short attack / release envelope to avoid clicks on each note.
  gain.gain.setValueAtTime(0.0001, safeStart);
  gain.gain.exponentialRampToValueAtTime(
    0.22,
    safeStart + 0.015,
  );
  gain.gain.setValueAtTime(
    0.22,
    safeStart + sustain,
  );
  gain.gain.exponentialRampToValueAtTime(
    0.0001,
    safeStart + sustain + 0.03,
  );

  oscillator.connect(gain);
  gain.connect(clickContext.destination);

  scheduledPlaybackNodes.add(oscillator);

  oscillator.onended = () => {
    scheduledPlaybackNodes.delete(oscillator);
  };

  oscillator.start(safeStart);
  oscillator.stop(safeStart + sustain + 0.05);
}

function stopPlaybackAudio() {
  playbackGeneration += 1;

  playbackTimerIds.forEach((timerId) => {
    window.clearTimeout(timerId);
  });

  playbackTimerIds.clear();

  scheduledPlaybackNodes.forEach((oscillator) => {
    try {
      oscillator.stop();
    } catch {
      // Oscillator may already have ended.
    }
  });

  scheduledPlaybackNodes.clear();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureClickContext() {
  if (!clickContext) {
    clickContext = new AudioContext({
      latencyHint: 'interactive',
    });

    // Shares this exact AudioContext with ScoreViewer's cursor clock
    // — see audioClock.js for why the cursor must read time from
    // here rather than performance.now().
    registerAudioClock(clickContext);
  }

  if (clickContext.state === 'suspended') {
    await clickContext.resume();
  }

  return clickContext;
}

function playClick(accent = false, scheduledTime = null) {
  if (!clickContext) return;

  const startTime = Math.max(
    scheduledTime ?? clickContext.currentTime,
    clickContext.currentTime,
  );

  const oscillator = clickContext.createOscillator();
  const gain = clickContext.createGain();

  oscillator.type = 'sine';

  oscillator.frequency.setValueAtTime(
    accent ? 1200 : 850,
    startTime,
  );

  gain.gain.setValueAtTime(
    0.0001,
    startTime,
  );

  gain.gain.exponentialRampToValueAtTime(
    0.35,
    startTime + 0.01,
  );

  gain.gain.exponentialRampToValueAtTime(
    0.0001,
    startTime + 0.11,
  );

  oscillator.connect(gain);
  gain.connect(clickContext.destination);

  scheduledClickNodes.add(oscillator);

  oscillator.onended = () => {
    scheduledClickNodes.delete(oscillator);
  };

  oscillator.start(startTime);
  oscillator.stop(startTime + 0.12);
}

async function prepareMicPermission() {
  const stream =
    await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });

  stream
    .getTracks()
    .forEach((track) => track.stop());
}

// Binary audio_frame wire format — see backend/main.py's
// _decode_binary_audio_frame, which this must match byte for byte.
// Fixed 16-byte little-endian header (sample_rate: uint32,
// note_index: int32 with -1 meaning "none", captured_at_ms:
// float64), followed by raw Int16 PCM samples. Replaces the old
// JSON {"type":"audio_frame","audio":[...]} shape: a ~1200-2048
// element float array cost ~40KB of JSON.stringify on the main
// thread per frame, plus matching parse cost on the server, for
// roughly 10x more bytes than this needs.
const AUDIO_FRAME_HEADER_BYTES = 16;
const AUDIO_FRAME_NOTE_INDEX_NULL = -1;

function encodeAudioFrame(
  sampleRate,
  noteIndex,
  capturedAtMs,
  floatSamples,
) {
  const buffer = new ArrayBuffer(
    AUDIO_FRAME_HEADER_BYTES + floatSamples.length * 2,
  );

  const header = new DataView(
    buffer,
    0,
    AUDIO_FRAME_HEADER_BYTES,
  );

  header.setUint32(0, sampleRate, true);

  header.setInt32(
    4,
    noteIndex == null
      ? AUDIO_FRAME_NOTE_INDEX_NULL
      : noteIndex,
    true,
  );

  header.setFloat64(8, capturedAtMs, true);

  const pcm = new Int16Array(
    buffer,
    AUDIO_FRAME_HEADER_BYTES,
  );

  for (let i = 0; i < floatSamples.length; i += 1) {
    const clamped = Math.max(
      -1,
      Math.min(1, floatSamples[i]),
    );

    pcm[i] =
      clamped < 0 ? clamped * 32768 : clamped * 32767;
  }

  return buffer;
}

// ------------------------------------------------------------------
// B1: microphone pre-warming
//
// AudioContext creation, getUserMedia negotiation, and a live
// stream's first samples all carry one-time startup cost (commonly
// 100-300ms). Paying that cost at the moment "Start Practice" is
// clicked pushed the whole opening bar's worth of frames late.
// Instead, buildMicCaptureGraph runs as soon as the musician reaches
// the "ready to practice" screen (see the useEffect in the Controls
// component that calls prewarmMicCapture), well before Start is
// clicked — the pre-warmed graph's frames are simply discarded (see
// prewarmed.frameCount below) until a real session claims it via
// wireMicMessageHandler. By the time a session actually begins, the
// graph most likely already exists and has already emitted several
// stable frames, so there's nothing left to build.
// ------------------------------------------------------------------

// ~80ms of worklet frames (~8ms each) — long enough to be past
// getUserMedia's own startup transient without adding a
// user-perceptible delay if the musician clicks Start immediately.
const MIN_WARMUP_FRAMES = 10;

let prewarmed = null; // { frameCount, stableAtMs } once acquisition succeeds
let prewarmGeneration = 0;

async function buildMicCaptureGraph() {
  micStream =
    await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });

  micContext = new AudioContext({
    latencyHint: 'interactive',
  });

  // Registered fresh on this AudioContext every time (a new
  // AudioContext is created each time — module registration doesn't
  // carry over from a previous one).
  await micContext.audioWorklet.addModule(
    new URL(
      '../audio/pitchCaptureWorklet.js',
      import.meta.url,
    ),
  );

  source =
    micContext.createMediaStreamSource(
      micStream,
    );

  // Runs on the audio thread, not the main thread — see
  // pitchCaptureWorklet.js. Each message carries one small
  // (~8ms-worth-of-samples) frame instead of ScriptProcessorNode's
  // 2048-sample (~43ms) buffer.
  processor = new AudioWorkletNode(
    micContext,
    'pitch-capture-processor',
  );

  // Deliberately no output connection. ScriptProcessorNode required
  // a live path to context.destination to fire at all, which is why
  // the old code connected it there — feeding the raw microphone
  // signal into the speakers while a metronome was also playing.
  // AudioWorkletNode keeps processing as long as its input is live
  // and process() returns true, with no destination connection
  // needed, so the microphone is captured but never played back into
  // the room.
  source.connect(processor);
}

// Discards frames during the pre-warm phase, just counting them so
// startBrowserMic knows whether the stream has already produced
// enough samples to be past its own startup transient.
function wireWarmupMessageHandler() {
  processor.port.onmessage = () => {
    if (!prewarmed || prewarmed.stableAtMs !== null) return;

    prewarmed.frameCount += 1;

    if (prewarmed.frameCount >= MIN_WARMUP_FRAMES) {
      prewarmed.stableAtMs = performance.now();
    }
  };
}

function wireMicMessageHandler(ws) {
  processor.port.onmessage = (event) => {
    if (
      !ws ||
      ws.readyState !== WebSocket.OPEN ||
      micStreamPaused
    ) {
      return;
    }

    // performance.now() at the moment this message is handled on
    // the main thread, not the worklet's own AudioContext-domain
    // capturedAtAudioTime (see pitchCaptureWorklet.js) — cross-clock
    // conversion isn't worth it here since postMessage from the
    // audio thread to the main thread is sub-millisecond, far below
    // this frame's own ~8ms accumulation window.
    const capturedAtMs = performance.now();

    // The frontend, not the server, is authoritative for "which note
    // is this frame played against" — see playbackPosition.js.
    // noteIndex is null before the cursor clock has started or after
    // it's finished the piece; the backend treats that as "nothing to
    // score" (a rest / past the end) instead of guessing from its own
    // elapsed-time clock, which has no way to know about repeats or
    // Targeted Practice segment jumps and also can't see the delay
    // between when this buffer was captured and when it arrives.
    const position = getPlaybackPosition();

    ws.send(
      encodeAudioFrame(
        micContext.sampleRate,
        position.noteIndex,
        capturedAtMs,
        event.data.samples,
      ),
    );

    if (DEBUG_PITCH_ALIGNMENT) {
      console.debug(
        '[align] sent note_index=%s elapsedBeats=%s',
        position.noteIndex,
        position.elapsedBeats?.toFixed?.(2),
      );
    }
  };
}

// Called from the "ready to practice" screen, well before Start is
// clicked — see the Controls component's useEffect. Idempotent and
// silent on failure: if this doesn't succeed (permission not yet
// granted, no device, superseded by a sheet change mid-acquisition),
// startBrowserMic below falls back to building everything fresh at
// session start, exactly as it did before B1 existed, and surfaces
// any real error there instead.
async function prewarmMicCapture() {
  if (micContext || micStream || processor) return;

  const generation = ++prewarmGeneration;

  try {
    await buildMicCaptureGraph();

    if (generation !== prewarmGeneration) {
      // Superseded (e.g. the sheet changed) while awaiting
      // permission/setup — tear down rather than leave an orphaned
      // stream open.
      stopBrowserMic();
      return;
    }

    prewarmed = { frameCount: 0, stableAtMs: null };
    wireWarmupMessageHandler();
  } catch {
    stopBrowserMic();
    prewarmed = null;
  }
}

function teardownPrewarmedMic() {
  prewarmGeneration += 1;

  if (prewarmed) {
    stopBrowserMic();
    prewarmed = null;
  }
}

async function startBrowserMic(ws) {
  if (micContext && processor && source && prewarmed) {
    // Reuse the pre-warmed graph instead of paying setup cost again
    // right at the moment practice begins. If it hasn't reported
    // stable audio yet — only possible if Start was clicked within
    // ~80ms of the ready screen appearing — wait briefly rather than
    // immediately forwarding a stream that hasn't settled.
    const deadline = performance.now() + 300;

    while (
      prewarmed.stableAtMs === null &&
      performance.now() < deadline
    ) {
      await sleep(10);
    }

    wireMicMessageHandler(ws);

    return;
  }

  // No pre-warmed graph (pre-warm failed, hasn't run yet, or was
  // torn down) — build everything fresh, same as before B1 existed.
  await buildMicCaptureGraph();
  wireMicMessageHandler(ws);
}

function stopBrowserMic() {
  if (processor) {
    processor.port.onmessage = null;
    processor.disconnect();
  }

  if (source) {
    source.disconnect();
  }

  if (micStream) {
    micStream
      .getTracks()
      .forEach((track) => track.stop());
  }

  if (micContext) {
    micContext.close();
  }

  micContext = null;
  micStream = null;
  processor = null;
  source = null;
  prewarmed = null;
}

function stopMetronomeLoop() {
  practiceClockGeneration += 1;

  practiceTimerIds.forEach((timerId) => {
    window.clearTimeout(timerId);
  });

  practiceTimerIds.clear();
  scheduledMetronomeEvents.clear();
  metronomeLoopPausedEvents = null;

  scheduledClickNodes.forEach(
    (oscillator) => {
      try {
        oscillator.stop();
      } catch {
        // Oscillator may already have ended.
      }
    },
  );

  scheduledClickNodes.clear();
}

function pauseMetronomeLoop() {
  if (!clickContext) return;

  // Freezes every already-scheduled click sound in place — click
  // start times are relative to the AudioContext's own clock, so
  // suspending it pauses them without destroying them.
  clickContext.suspend();

  const now = performance.now();
  const paused = [];

  scheduledMetronomeEvents.forEach((entry, timerId) => {
    window.clearTimeout(timerId);
    practiceTimerIds.delete(timerId);

    paused.push({
      eventName: entry.eventName,
      detail: entry.detail,
      remainingMs: Math.max(0, entry.deadlineMs - now),
      generation: entry.generation,
    });
  });

  scheduledMetronomeEvents.clear();
  metronomeLoopPausedEvents = paused;
}

function resumeMetronomeLoop() {
  if (!clickContext) return;

  clickContext.resume();

  const paused = metronomeLoopPausedEvents || [];
  metronomeLoopPausedEvents = null;

  paused.forEach(({ eventName, detail, remainingMs, generation }) => {
    const deadlineMs = performance.now() + remainingMs;

    const timerId = window.setTimeout(() => {
      practiceTimerIds.delete(timerId);
      scheduledMetronomeEvents.delete(timerId);

      if (generation !== practiceClockGeneration) return;

      window.dispatchEvent(
        new CustomEvent(eventName, { detail }),
      );
    }, remainingMs);

    practiceTimerIds.add(timerId);
    scheduledMetronomeEvents.set(timerId, {
      eventName,
      detail,
      deadlineMs,
      generation,
    });
  });
}

// One "Recent Issues" row, shared by both Recent Issues popovers below (the
// practice panel and the compact toolbar) so they cannot drift apart. Same facts
// as backend practice_rules.py readable_mistakes (the AI coach / MCP view):
// expected and played note at concert pitch, signed cents, sharp/flat.
function MistakeRow({ mistake }) {
  return (
    <div className="mb-2 last:mb-0 rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-100">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">
          {mistake.note_name ||
            mistake.expected_note ||
            `Note ${mistake.note_index ?? '--'}`}
        </span>

        {mistake.pitch_direction && (
          <span className="text-xs text-rose-300">
            {mistake.pitch_direction === 'high'
              ? 'High'
              : mistake.pitch_direction === 'low'
                ? 'Low'
                : mistake.pitch_direction}
          </span>
        )}
      </div>

      {/* "Expected A4, played G#4, 112 cents flat" -- position alone (the old
          generic mistake.message) doesn't tell a musician what to actually do
          about it; these three figures already existed in the backend
          comparison, just never reached this row. */}
      {mistake.expected_note &&
      mistake.played_note &&
      mistake.cent_diff != null ? (
        <p className="mt-1 text-xs text-rose-200/70">
          Expected {mistake.expected_note}, played{' '}
          {mistake.played_note},{' '}
          {Math.abs(Math.round(mistake.cent_diff))} cents{' '}
          {mistake.cent_diff > 0 ? 'sharp' : 'flat'}
        </p>
      ) : (
        mistake.message && (
          <p className="mt-1 text-xs text-rose-200/70">
            {mistake.message}
          </p>
        )
      )}
    </div>
  );
}

function AutoFinishToggle({ checked, onChange }) {
  return (
    <label className="flex items-center gap-2 text-sm text-slate-300">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      Finish automatically when the piece ends
    </label>
  );
}

function StepBadge({
  number,
  label,
  active,
  done,
}) {
  return (
    <div
      className={`flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold ${active
        ? 'bg-indigo-500 text-on-indigo'
        : done
          ? 'bg-emerald-500/20 text-emerald-300'
          : 'bg-slate-800 text-slate-400'
        }`}
    >
      <span>{number}</span>
      <span>{label}</span>
    </div>
  );
}

function PlayIcon({ className }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M8 5.5v13l11-6.5-11-6.5Z" />
    </svg>
  );
}

function PauseIcon({ className }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <rect x="6" y="5" width="4" height="14" rx="1" />
      <rect x="14" y="5" width="4" height="14" rx="1" />
    </svg>
  );
}

function StopIcon({ className }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

export default function Controls() {
  const [selectedFile, setSelectedFile] =
    useState(null);

  const inputRef = useRef(null);

  // Mirror of isPlaying for cleanup closures that capture an old render.
  const isPlayingRef = useRef(false);

  const [tempoConfirmed, setTempoConfirmed] =
    useState(false);

  const [countInBusy, setCountInBusy] =
    useState(false);

  const [countInNumber, setCountInNumber] =
    useState(null);

  // Facts about the latest session that the Practice Result needs but
  // the stats response does not carry.
  const endedEarlyRef = useRef(false);
  const wasPausedRef = useRef(false);

  // True while onEnd is running: Stop and auto-finish share that
  // handler and must not post the same session's end twice.
  const endingRef = useRef(false);

  const {
    sheet,
    sheetNotice,
    session,
    tempo,
    enableMetronome,
    enableFeedback,
    autoFinish,
    uploadBusy,
    practiceBusy,
    practicePaused,
    audioSource,
    stats,
    resultModalOpen,
    error,
    instrument,
    isPlaying,
    isPaused,
    latestPitch,
    mistakes,
    setTempo,
    setEnableMetronome,
    setEnableFeedback,
    setAutoFinish,
    setSheet,
    setInstrument,
    setSheetNotice,
    setSession,
    setStats,
    closeResultModal,
    setPreviewMeasures,
    setWsStatus,
    setError,
    setUploadBusy,
    setPracticeBusy,
    setPracticePaused,
    setLatestPitch,
    addMistake,
    resetPractice,
    setIsPlaying,
    setIsPaused,
  } = useMaistroStore();

  // Feedback redesign: the live status region's "Measure 9 · Beat 3"
  // label reads the SAME clock PracticeProgress already renders
  // elsewhere in this panel, rather than a second, independently
  // computed one that could drift from it -- see usePracticeClock.
  const practiceClock = usePracticeClock();

  const autoFinishCountdown = useAutoFinish({
    enabled: autoFinish,
    sessionActive: practiceBusy,
    paused: practicePaused,
    onFinish: onEnd,
  });

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const scoreTimeline = useMemo(
    () =>
      buildScoreTimeline(
        sheet?.musicxml,
      ),
    [sheet?.musicxml],
  );

  const selectedInstrument = useMemo(
    () => getInstrument(instrument),
    [instrument],
  );

  const timeSignature = {
    beats: scoreTimeline.beatsPerMeasure,
    beatType: scoreTimeline.beatType,
    label: scoreTimeline.timeSignature,
    detected:
      scoreTimeline.totalMeasures > 0,
  };

  useEffect(() => {
    setTempoConfirmed(false);
    setCountInBusy(false);
    setCountInNumber(null);
  }, [sheet?.sheet_id]);

  useEffect(() => {
    return () => {
      stopMetronomeLoop();
      stopPlaybackAudio();
      stopBrowserMic();

      if (
        activeSocket?.readyState ===
        WebSocket.OPEN
      ) {
        activeSocket.close();
      }
    };
  }, []);

  // Stop reference playback if the sheet changes out from under it
  // (e.g. a new upload), so tones from the old score can't linger.
  useEffect(() => {
    return () => {
      if (isPlayingRef.current) {
        stopPlayback();
      }
    };
  }, [sheet?.sheet_id]);

  // B1: pre-warm the microphone pipeline as soon as the "ready to
  // practice" screen is reachable — well before the musician clicks
  // Start — so session start (onStartWithCountIn / startBrowserMic)
  // only has to reuse an already-live capture graph instead of
  // paying getUserMedia/AudioContext/AudioWorklet setup cost at that
  // exact moment. Re-fires once practiceBusy goes back to false
  // (session ended), since stopBrowserMic already tore down the
  // previous graph and the next attempt needs its own. No cleanup
  // function here deliberately: tearing down on every dependency
  // change would race against startBrowserMic reusing the graph the
  // instant a real session starts (practiceBusy flips to true) —
  // teardown instead happens explicitly, in onChangeSheet and on
  // unmount (see the effect above).
  useEffect(() => {
    if (
      audioSource === 'browser' &&
      tempoConfirmed &&
      !practiceBusy &&
      !countInBusy
    ) {
      prewarmMicCapture();
    }
  }, [
    audioSource,
    tempoConfirmed,
    practiceBusy,
    countInBusy,
    sheet?.sheet_id,
  ]);

  async function onUpload() {
    const file =
      inputRef.current?.files?.[0];

    if (!instrument) {
      setError(
        'Choose an instrument above before uploading.',
      );
      return;
    }

    if (!file) {
      setError(
        'Choose a PNG or JPG music sheet first.',
      );
      return;
    }

    const allowedTypes = [
      'image/png',
      'image/jpeg',
    ];

    const allowedExtensions = [
      '.png',
      '.jpg',
      '.jpeg',
    ];

    const filename =
      file.name.toLowerCase();

    const hasAllowedExtension =
      allowedExtensions.some((ext) =>
        filename.endsWith(ext),
      );

    if (
      !allowedTypes.includes(file.type) ||
      !hasAllowedExtension
    ) {
      setError(
        'Invalid file. Please upload a PNG or JPG image only.',
      );

      inputRef.current.value = '';
      setSelectedFile(null);

      return;
    }

    setUploadBusy(true);
    setError('');

    try {
      const uploaded =
        await uploadSheet(
          file,
          instrument,
        );

      setSheetNotice(
        uploaded.is_duplicate
          ? 'This file was already in your library — loaded the existing version instead of converting it again.'
          : null,
      );

      setSheet(uploaded);
      setTempoConfirmed(false);
    } catch (err) {
      setError(
        err.response?.data?.detail?.message ||
        err.response?.data?.detail ||
        err.message,
      );
    } finally {
      setUploadBusy(false);
    }
  }

  // Resolves once the practice WebSocket is open AND (for the
  // browser audio source) the microphone is actually capturing —
  // NOT once the socket object has merely been created. Both of
  // those happen asynchronously and can each take anywhere from a
  // few milliseconds to several hundred (WS handshake round-trip,
  // then a fresh getUserMedia() call to spin up the real capture
  // stream, even with permission already granted). The practice
  // clock (see startMetronomeLoop / ScoreViewer's runCursorClock,
  // which is what note_index gets published from) must not start
  // until this resolves — starting it on a fixed, arbitrary lead-in
  // instead let the clock get a head start on the mic, so the very
  // first real audio frames landed on whatever note the clock had
  // already ticked forward to by the time the mic caught up. That
  // showed up as a fixed but variable-looking offset for exactly as
  // long as this setup took — worst right at the start of a piece,
  // since that's the only place a session-start skew can bite.
  async function openBackendPracticeSession(
    targetScope = null,
  ) {
    if (!instrument) {
      throw new Error(
        'No instrument selected.',
      );
    }

    const newSession =
      await startSession({
        sheet_id: sheet.sheet_id,
        tempo,
        instrument,
        enable_metronome:
          enableMetronome,
        enable_feedback:
          enableFeedback,
        target_scope:
          targetScope || undefined,
      });

    // Live marking uses the backend's verdict thresholds -- the same ones
    // the practice result is scored with (backend/settings.py).
    applyVerdictThresholds(newSession.config?.verdict_thresholds);

    cancelQueuedUiUpdates();

    setSession(newSession);
    wasPausedRef.current = false;

    const ws =
      openPracticeSocket(
        newSession.session_id,
      );

    activeSocket = ws;

    setWsStatus('connecting');

    let settleReady;
    let rejectReady;

    const readyPromise = new Promise(
      (resolve, reject) => {
        settleReady = resolve;
        rejectReady = reject;
      },
    );

    const readyTimeoutId = window.setTimeout(() => {
      rejectReady(
        new Error(
          'Timed out connecting to the practice session — check the microphone permission and try again.',
        ),
      );
    }, 8000);

    // B5: session start must not let the cursor/metronome begin
    // before BOTH of these are true — the WebSocket transport
    // opening (onopen) only means the connection exists, not that
    // the backend has finished loading the session/sheet and is
    // actually ready to receive frames (that's the explicit "ready"
    // message practice_ws sends — see main.py), and separately, for
    // the browser audio source, that the microphone is genuinely
    // capturing. Either one lagging behind would mean the opening
    // notes get analyzed late purely because analysis hadn't started
    // yet, not because anything about the notes themselves was slow.
    let micReady = audioSource !== 'browser';
    let backendReady = false;

    function maybeSettleReady() {
      if (!micReady || !backendReady) return;

      window.clearTimeout(readyTimeoutId);
      settleReady();
    }

    ws.onopen = async () => {
      setWsStatus('connected');

      try {
        if (
          audioSource === 'browser'
        ) {
          await startBrowserMic(ws);
        }

        micReady = true;
        maybeSettleReady();
      } catch (err) {
        window.clearTimeout(readyTimeoutId);
        rejectReady(err);
      }
    };

    ws.onmessage = (event) => {
      let msg;

      try {
        msg = JSON.parse(
          event.data,
        );
      } catch {
        return;
      }

      if (msg.type === 'ready') {
        backendReady = true;
        maybeSettleReady();
      }

      if (
        msg.type ===
        'pitch_update'
      ) {
        recordNoteVerdictFrame(msg);

        // Every frame, not the throttled UI feed: auto-finish counts
        // consecutive ones. Deliberately not tied to note_index, which
        // is null past the end of the piece.
        window.dispatchEvent(
          new CustomEvent('maistro:pitch-frame', {
            detail: { confidence: msg.confidence },
          }),
        );

        queueUiUpdate(
          { pitch: msg },
          setLatestPitch,
          addMistake,
        );
      }

      if (
        msg.type === 'mistake'
      ) {
        queueUiUpdate(
          { mistake: msg },
          setLatestPitch,
          addMistake,
        );
      }

      if (
        msg.type === 'error'
      ) {
        setError(
          msg.message ||
          msg.code,
        );
      }
    };

    ws.onclose = () => {
      cancelQueuedUiUpdates();

      setWsStatus(
        'disconnected',
      );

      stopBrowserMic();

      window.clearTimeout(readyTimeoutId);
      rejectReady(
        new Error(
          'Practice session closed before it was ready.',
        ),
      );
    };

    ws.onerror = () => {
      setError(
        'WebSocket connection failed.',
      );

      window.clearTimeout(readyTimeoutId);
      rejectReady(
        new Error('WebSocket connection failed.'),
      );
    };

    // A promise settled twice is a no-op past the first call (both
    // settleReady/rejectReady above and this rejection path race
    // harmlessly), so onclose/onerror firing after onopen already
    // resolved this — e.g. a normal end-of-session close — has no
    // effect here.
    await readyPromise;

    return newSession;
  }

  function schedulePracticeEvent(
    eventName,
    detail,
    audioTime,
    generation,
  ) {
    const delayMs =
      Math.max(
        0,
        (audioTime -
          clickContext.currentTime) *
        1000,
      );

    const deadlineMs = performance.now() + delayMs;

    const timerId =
      window.setTimeout(() => {
        practiceTimerIds.delete(
          timerId,
        );
        scheduledMetronomeEvents.delete(timerId);

        if (
          generation !==
          practiceClockGeneration
        ) {
          return;
        }

        window.dispatchEvent(
          new CustomEvent(
            eventName,
            {
              detail,
            },
          ),
        );
      }, delayMs);

    practiceTimerIds.add(
      timerId,
    );

    scheduledMetronomeEvents.set(timerId, {
      eventName,
      detail,
      deadlineMs,
      generation,
    });
  }

  // `timeline` is either the full-piece scoreTimeline (normal
  // practice) or a synthetic, stitched-together timeline covering
  // only a Targeted Practice selection (see buildTargetedTimeline).
  // Either way it's played back start-to-finish at beat 0..
  // totalBeats with no further offsetting — a targeted timeline's
  // measures are already back-to-back in the order they should be
  // played/jumped through, so this function never needs to know
  // it's looking at anything other than "the piece to play."
  async function startMetronomeLoop(
    timeline = scoreTimeline,
  ) {
    stopMetronomeLoop();

    if (timeline.totalBeats <= 0) {
      throw new Error(
        'MAIstro could not calculate the score duration.',
      );
    }

    await ensureClickContext();

    const generation =
      practiceClockGeneration;

    const secondsPerBeat =
      60 / tempo;

    const leadInSeconds = 0.08;

    const startAudioTime =
      clickContext.currentTime +
      leadInSeconds;

    const startPerformanceMs =
      performance.now() +
      leadInSeconds * 1000;

    const wholeBeatCount =
      Math.ceil(
        timeline.totalBeats -
        0.000001,
      );

    for (
      let beatIndex = 0;
      beatIndex < wholeBeatCount;
      beatIndex += 1
    ) {
      const scoreBeat =
        beatIndex;

      const scoreState =
        getScoreStateAtBeat(
          timeline,
          scoreBeat,
        );

      const scheduledTime =
        startAudioTime +
        scoreBeat *
        secondsPerBeat;

      const accent =
        scoreState.beatInMeasure ===
        1;

      if (
        enableMetronome
      ) {
        playClick(
          accent,
          scheduledTime,
        );
      }

      schedulePracticeEvent(
        'maistro:beat',
        {
          beatNumber:
            beatIndex + 1,
          elapsedBeats:
            scoreBeat,
          beatInMeasure:
            scoreState.beatInMeasure,
          beatsPerMeasure:
            scoreState.beatsPerMeasure,
          measureNumber:
            scoreState.measureNumber,
          tempo,
        },
        scheduledTime,
        generation,
      );
    }

    const completionAudioTime =
      startAudioTime +
      timeline.totalBeats *
      secondsPerBeat;

    schedulePracticeEvent(
      'maistro:score-complete',
      {
        totalBeats: timeline.totalBeats,
        tempo,
      },
      completionAudioTime,
      generation,
    );

    return {
      startAudioTime,
      startPerformanceMs,
      totalBeats: timeline.totalBeats,
      tempo,
      beatType: timeline.beatType,
      timeSignature: timeline.timeSignature,
      // Carried through to PracticeProgress/ScoreViewer via the
      // maistro:practice-start event detail, so their own beat ->
      // measure/cursor mapping uses this same stitched timeline
      // instead of the full-piece one.
      timeline,
    };
  }

  // ----------------------------------------------------------------
  // Reference playback
  // ----------------------------------------------------------------

  function getPlaybackNotes() {
    const rawNotes = Array.isArray(sheet?.notes)
      ? sheet.notes
      : [];

    return rawNotes
      .map((note) => {
        const startQuarter = Number(
          note.start_quarter ??
          note.startQuarter ??
          note.start ??
          0,
        );

        const durationQuarter = Number(
          note.duration_quarter ??
          note.durationQuarter ??
          note.duration ??
          0,
        );

        const frequency = Number(
          note.frequency ?? note.freq ?? 0,
        );

        const isRest = Boolean(
          note.is_rest ?? note.isRest ?? false,
        );

        return {
          startQuarter,
          durationQuarter,
          frequency,
          isRest,
        };
      })
      .filter(
        (note) =>
          Number.isFinite(note.startQuarter) &&
          Number.isFinite(note.durationQuarter) &&
          note.durationQuarter > 0,
      );
  }

  async function onStartPlayback() {
    if (!sheet?.sheet_id) {
      setError(
        'Upload and convert a music sheet first.',
      );
      return;
    }

    if (practiceBusy) {
      setError(
        'Stop the practice session before playing the reference.',
      );
      return;
    }

    const notes = getPlaybackNotes();

    if (notes.length === 0) {
      setError(
        'This sheet has no playable notes to preview.',
      );
      return;
    }

    setError('');

    await ensureClickContext();

    // Invalidate any previous playback run and start a new one.
    stopPlaybackAudio();

    const generation = playbackGeneration;

    const secondsPerBeat = 60 / tempo;

    // scoreTimeline works in "beats" (denominator units); the note
    // list is in quarter-note units. Convert quarters -> beats using
    // the score's beat type (e.g. in 6/8 an eighth is one beat).
    const quartersToBeats =
      (scoreTimeline.beatType || 4) / 4;

    const leadInSeconds = 0.12;

    const startAudioTime =
      clickContext.currentTime + leadInSeconds;

    const startPerformanceMs =
      performance.now() + leadInSeconds * 1000;

    // Total beats to animate the cursor over: prefer the timeline's
    // value, fall back to the furthest note end (don't assume the
    // note array is already in time order).
    const notesEndQuarter = notes.reduce(
      (max, note) =>
        Math.max(
          max,
          note.startQuarter + note.durationQuarter,
        ),
      0,
    );

    const totalBeats =
      scoreTimeline.totalBeats > 0
        ? scoreTimeline.totalBeats
        : notesEndQuarter * quartersToBeats;

    // Schedule a sine tone for every non-rest note.
    notes.forEach((note) => {
      if (note.isRest || note.frequency <= 0) return;

      const noteStartSeconds =
        note.startQuarter *
        quartersToBeats *
        secondsPerBeat;

      const noteDurationSeconds =
        note.durationQuarter *
        quartersToBeats *
        secondsPerBeat;

      playTone(
        note.frequency,
        startAudioTime + noteStartSeconds,
        noteDurationSeconds,
      );
    });

    // Drive the existing OSMD cursor: practice-start kicks off the
    // beat clock in ScoreViewer, which animates from these values.
    window.dispatchEvent(
      new CustomEvent('maistro:practice-reset'),
    );

    window.dispatchEvent(
      new CustomEvent('maistro:practice-start', {
        detail: {
          startPerformanceMs,
          startAudioTime,
          totalBeats,
          tempo,
        },
      }),
    );

    setIsPlaying(true);

    // When the piece finishes, flip playback off and let the cursor
    // settle on the final note (score-complete leaves it visible).
    onPlaybackEnded = () => {
      setIsPlaying(false);
      window.dispatchEvent(
        new CustomEvent('maistro:score-complete', {
          detail: { totalBeats, tempo },
        }),
      );
    };

    const endDelayMs = Math.max(
      0,
      (startAudioTime - clickContext.currentTime) * 1000 +
      totalBeats * secondsPerBeat * 1000 +
      120,
    );

    playbackEndDeadlineMs = performance.now() + endDelayMs;

    const endTimerId = window.setTimeout(() => {
      playbackTimerIds.delete(endTimerId);

      if (playbackEndTimerId === endTimerId) {
        playbackEndTimerId = null;
        playbackEndDeadlineMs = null;
      }

      if (generation !== playbackGeneration) return;

      onPlaybackEnded?.();
      onPlaybackEnded = null;
    }, endDelayMs);

    playbackEndTimerId = endTimerId;
    playbackTimerIds.add(endTimerId);
  }

  async function onPausePlayback() {
    if (!isPlaying || isPaused) return;
    if (!clickContext) return;

    // Freeze every already-scheduled tone in place. Oscillator
    // start/stop times are relative to the AudioContext's own
    // clock, so suspending it pauses them without destroying them —
    // resuming later continues exactly where they left off.
    await clickContext.suspend();

    // The end-of-piece timer runs on the wall clock, not the audio
    // context, so it has to be paused separately: cancel it and
    // remember how much time was left.
    if (playbackEndTimerId !== null) {
      window.clearTimeout(playbackEndTimerId);
      playbackTimerIds.delete(playbackEndTimerId);
      playbackEndTimerId = null;
    }

    if (playbackEndDeadlineMs !== null) {
      playbackRemainingEndMs = Math.max(
        0,
        playbackEndDeadlineMs - performance.now(),
      );
      playbackEndDeadlineMs = null;
    }

    window.dispatchEvent(
      new CustomEvent('maistro:practice-pause'),
    );

    setIsPaused(true);
  }

  async function onResumePlayback() {
    if (!isPlaying || !isPaused) return;
    if (!clickContext) return;

    const generation = playbackGeneration;

    await clickContext.resume();

    const remainingMs = playbackRemainingEndMs ?? 0;
    playbackRemainingEndMs = null;
    playbackEndDeadlineMs = performance.now() + remainingMs;

    const endTimerId = window.setTimeout(() => {
      playbackTimerIds.delete(endTimerId);

      if (playbackEndTimerId === endTimerId) {
        playbackEndTimerId = null;
        playbackEndDeadlineMs = null;
      }

      if (generation !== playbackGeneration) return;

      onPlaybackEnded?.();
      onPlaybackEnded = null;
    }, remainingMs);

    playbackEndTimerId = endTimerId;
    playbackTimerIds.add(endTimerId);

    window.dispatchEvent(
      new CustomEvent('maistro:practice-resume'),
    );

    setIsPaused(false);
  }

  function stopPlayback() {
    // If we're stopping from a paused state, the shared AudioContext
    // is suspended — resume it first so it isn't left silently stuck
    // for the next playback run or the metronome during practice.
    if (clickContext?.state === 'suspended') {
      clickContext.resume();
    }

    stopPlaybackAudio();

    playbackEndTimerId = null;
    playbackEndDeadlineMs = null;
    playbackRemainingEndMs = null;
    onPlaybackEnded = null;

    setIsPlaying(false);
    setIsPaused(false);

    // Retract the cursor / indicator, same as ending a session.
    window.dispatchEvent(
      new CustomEvent('maistro:practice-stop'),
    );

    window.dispatchEvent(
      new CustomEvent('maistro:practice-reset'),
    );
  }

  async function onStartWithCountIn({
    targetScope = null,
    timeline = scoreTimeline,
  } = {}) {
    if (!sheet?.sheet_id) {
      setError(
        'Upload and convert a music sheet first.',
      );
      return;
    }

    if (!instrument) {
      setError(
        'No instrument is set for this sheet — try selecting it again.',
      );
      return;
    }

    if (!tempoConfirmed) {
      setError(
        'Confirm the tempo first before starting practice.',
      );
      return;
    }

    // Reference playback and a live session can't run together —
    // they share the cursor and the audio context.
    if (isPlaying) {
      stopPlayback();
    }

    setError('');
    resetPractice();
    noteFrameStreaks = {};
    noteFrameCounters = {};
    lastTalliedNoteIndex = null;
    micStreamPaused = false;

    try {
      // Part B2: confirm the note_index -> SVG element map is
      // actually built before practice can start, rather than
      // assuming OSMD finished rendering in time — see
      // elementMapReadiness.js. In the normal case (the score has
      // been visible on screen since well before the musician
      // reached this button) this resolves immediately; the await
      // only matters if rendering is somehow still catching up.
      const mapReadyAtMs =
        await waitForElementMapReady(3000);

      const sessionStartAtMs = performance.now();

      if (mapReadyAtMs === null) {
        console.warn(
          '[MAIstro] note_index -> SVG element map was not ready before practice started (timed out after 3s) — early wrong-note marks may be dropped or delayed.',
        );
      } else {
        console.info(
          `[MAIstro] Element map ready at ${mapReadyAtMs.toFixed(1)}ms, session starting at ${sessionStartAtMs.toFixed(1)}ms (map was ready ${(sessionStartAtMs - mapReadyAtMs).toFixed(1)}ms before session start).`,
        );
      }

      await ensureClickContext();

      // Skipped when B1's mic pre-warming (see the useEffect that
      // calls prewarmMicCapture) already has a live stream — asking
      // for permission again here would just be a second, redundant
      // getUserMedia() round-trip right before the count-in, exactly
      // the kind of moment-of-start cost B1 exists to avoid.
      if (
        audioSource === 'browser' &&
        !micStream
      ) {
        await prepareMicPermission();
      }

      setCountInBusy(true);

      const intervalMs =
        60000 / tempo;

      const countBeats =
        timeSignature.beats ||
        4;

      window.dispatchEvent(
        new CustomEvent(
          'maistro:practice-reset',
        ),
      );

      for (
        let i = 1;
        i <= countBeats;
        i += 1
      ) {
        setCountInNumber(i);

        playClick(i === 1);

        window.dispatchEvent(
          new CustomEvent(
            'maistro:count-in',
            {
              detail: {
                count: i,
                total: countBeats,
                timeSignature:
                  timeSignature.label,
                tempo,
              },
            },
          ),
        );

        await sleep(
          intervalMs,
        );
      }

      // countInBusy deliberately stays true through this call, not
      // just through the count-in beats themselves — it now actually
      // waits for the WebSocket and (for the browser audio source)
      // the microphone to be genuinely ready (see
      // openBackendPracticeSession), which can take a visible
      // fraction of a second. Clearing it earlier would flash the
      // "ready to practice" screen back on for that gap.
      setCountInNumber(null);

      await openBackendPracticeSession(
        targetScope,
      );

      setCountInBusy(false);
      setPracticeBusy(true);

      const practiceClock =
        await startMetronomeLoop(
          timeline,
        );

      window.dispatchEvent(
        new CustomEvent(
          'maistro:practice-start',
          {
            detail:
              practiceClock,
          },
        ),
      );
    } catch (err) {
      setCountInBusy(false);
      setPracticeBusy(false);

      setError(
        err.response?.data
          ?.detail ||
        err.message,
      );
    }
  }

  // ----------------------------------------------------------------
  // Targeted Practice
  //
  // Entry point for every option in the post-session Targeted
  // Practice picker. `scope` is either
  // { mode: 'range', start_measure, end_measure } or
  // { mode: 'measures', measures: [...] } (recommended and manual
  // picks both funnel through this shape).
  //
  // Both shapes resolve to the same flat, sorted list of measure
  // numbers, which resolvePracticeSegments groups into maximal
  // contiguous runs — a manual pick of [5, 10, 15] becomes three
  // one-measure segments; a range or an adjacent manual pick like
  // [5, 6, 7] stays a single segment. buildTargetedTimeline then
  // stitches those segments back-to-back with no gap into a
  // synthetic timeline that plugs into the exact same beat/cursor
  // machinery a normal full-piece session uses — the metronome,
  // score cursor, and progress bar all jump straight from one
  // segment to the next with no changes of their own required (see
  // startMetronomeLoop, PracticeProgress.jsx, ScoreViewer.jsx).
  //
  // The backend mirrors this with the same segment list (see
  // measure_time_bounds / resolve_targeted_elapsed in the backend),
  // so pitch matching during the WS session lines up with whichever
  // measure is actually sounding at each moment, not a straight
  // read-through of the original score.
  async function onStartTargetedPractice(scope) {
    if (!scope) return;

    closeResultModal();

    const measureNumbers =
      scope.mode === 'range'
        ? Array.from(
          {
            length:
              scope.end_measure -
              scope.start_measure +
              1,
          },
          (_, index) =>
            scope.start_measure + index,
        )
        : [...scope.measures];

    const segments = resolvePracticeSegments(
      measureNumbers,
    );

    const targetedTimeline = buildTargetedTimeline(
      scoreTimeline,
      segments,
    );

    if (targetedTimeline.totalBeats <= 0) {
      setError(
        'Could not find the selected measures in this sheet.',
      );
      return;
    }

    await onStartWithCountIn({
      targetScope: {
        ...scope,
        segments: segments.map((segment) => ({
          start_measure: segment.start,
          end_measure: segment.end,
        })),
      },
      timeline: targetedTimeline,
    });

    // Keep the selection highlighted on the score for the whole
    // session — onStartWithCountIn's resetPractice() call clears it
    // first, so it's set again here once the session is live. See
    // onEnd for where it gets cleared again.
    setPreviewMeasures(measureNumbers);
  }

  async function onPausePractice() {
    if (!practiceBusy || practicePaused) return;

    micStreamPaused = true;
    pauseMetronomeLoop();

    window.dispatchEvent(
      new CustomEvent('maistro:practice-pause'),
    );

    wasPausedRef.current = true;
    setPracticePaused(true);
  }

  async function onResumePractice() {
    if (!practiceBusy || !practicePaused) return;

    micStreamPaused = false;
    resumeMetronomeLoop();

    window.dispatchEvent(
      new CustomEvent('maistro:practice-resume'),
    );

    setPracticePaused(false);
  }

  async function onEnd() {
    if (
      !session?.session_id ||
      endingRef.current
    ) {
      return;
    }

    endingRef.current = true;

    // Read before 'maistro:practice-stop' below resets it.
    endedEarlyRef.current =
      !autoFinishCountdown.hasScoreCompleted();

    setError('');

    // The transition check inside recordNoteVerdictFrame only ever
    // finalizes the OUTGOING note when the cursor moves to the next
    // one -- the last note of the piece (or whatever note was active
    // when practice was stopped early) never gets that transition, so
    // it needs the same uncertain check run here once, before the
    // note-tracking state below is torn down.
    finalizeUncertainVerdict(lastTalliedNoteIndex);

    try {
      // If we're stopping from a paused state, the shared
      // AudioContext is suspended — resume it first so it isn't
      // left silently stuck for the next session or reference
      // playback.
      if (clickContext?.state === 'suspended') {
        clickContext.resume();
      }

      micStreamPaused = false;

      stopMetronomeLoop();

      window.dispatchEvent(
        new CustomEvent(
          'maistro:practice-stop',
        ),
      );

      if (
        activeSocket?.readyState ===
        WebSocket.OPEN
      ) {
        activeSocket.send(
          JSON.stringify({
            type: 'end',
          }),
        );

        activeSocket.close();
      }

      stopBrowserMic();

      const ended =
        await endSession(
          session.session_id,
        );

      const fullStats =
        await getStats(
          session.session_id,
        );

      // Score marks and Recent Issues follow the result's per-note verdicts,
      // so what is red on the score is exactly what mistakes_count counts.
      reconcileNoteVerdicts(fullStats.note_verdicts);

      if (fullStats.note_verdicts) {
        // Drop any live row still waiting for its UI flush, then keep only
        // rows for notes the result counted as wrong (the same filter the
        // coach's readable_mistakes gets, see backend practice_rules.py).
        cancelQueuedUiUpdates();

        useMaistroStore.setState((state) => ({
          mistakes: state.mistakes.filter(
            (mistake) =>
              fullStats.note_verdicts[mistake.note_index] === 'wrong',
          ),
        }));
      }

      // GET /stats wins over the end response: it is scoped like the result
      // the coach sees (a Targeted Practice "measures" session is judged only
      // on its measures) and matches note_verdicts, which the end response's
      // unscoped figures may not.
      setStats({
        ...ended,
        ...fullStats,
      });
    } catch (err) {
      setError(
        err.response?.data?.detail ||
        err.message,
      );
    } finally {
      endingRef.current = false;
      setPracticeBusy(false);
      setPracticePaused(false);
      setWsStatus(
        'disconnected',
      );
      // Clears any Targeted Practice highlight left over from the
      // session that just ended — the fresh Practice Result modal
      // (opened by setStats above) sets its own preview as soon as
      // the musician starts interacting with its picker.
      setPreviewMeasures(null);
    }
  }

  function onChangeSheet() {
    if (
      practiceBusy ||
      countInBusy
    ) {
      setError(
        'End the current practice session before uploading another sheet.',
      );
      return;
    }

    stopMetronomeLoop();
    teardownPrewarmedMic();

    window.dispatchEvent(
      new CustomEvent(
        'maistro:practice-reset',
      ),
    );

    setTempoConfirmed(false);
    setSheet(null);
    setSession(null);
    setStats(null);
    setSelectedFile(null);
    setSheetNotice(null);

    if (inputRef.current) {
      inputRef.current.value = '';
    }

    resetPractice();
    noteFrameStreaks = {};
    noteFrameCounters = {};
    lastTalliedNoteIndex = null;
  }

  function onChangeTempo() {
    if (
      practiceBusy ||
      countInBusy
    ) {
      setError(
        'End the current practice session before changing tempo.',
      );
      return;
    }

    setTempoConfirmed(false);
    setSession(null);
    setStats(null);
    resetPractice();
    noteFrameStreaks = {};
    noteFrameCounters = {};
    lastTalliedNoteIndex = null;

    window.dispatchEvent(
      new CustomEvent(
        'maistro:practice-reset',
      ),
    );
  }

  /*
   * STEP 1
   * Music Sheet
   *
   * Instrument selection is intentionally NOT here.
   * The instrument was already selected before this screen.
   */
  if (!sheet) {
    return (
      <section className="rounded-2xl border border-slate-800/70 bg-slate-900/60 p-4">
        <div className="mb-3 flex flex-wrap gap-2">
          <StepBadge
            number="1"
            label="Sheet"
            active
          />

          <StepBadge
            number="2"
            label="Tempo"
          />

          <StepBadge
            number="3"
            label="Practice"
          />
        </div>

        <div className="mb-3">
          <h2 className="text-xl font-semibold text-ink-strong">
            Upload Music Sheet
          </h2>
        </div>

        <div className="mb-3 rounded-xl border border-slate-800/70 p-3">
          <InstrumentPicker
            selectedInstrument={instrument}
            onSelect={setInstrument}
          />
        </div>

        <div className="rounded-xl border border-slate-800/70 p-4">
          <label className="mb-2 block text-sm font-medium text-slate-300">
            PNG or JPG
          </label>

          <input
            ref={inputRef}
            type="file"
            accept=".png,.jpg,.jpeg,image/png,image/jpeg"
            onChange={(e) => {
              setSelectedFile(
                e.target.files?.[0] ||
                null,
              );

              setError('');
            }}
            className="mb-3 block w-full text-sm text-slate-300 file:mr-3 file:rounded-lg file:border-0 file:bg-indigo-500 file:px-3 file:py-2 file:text-white"
          />

          {selectedFile && (
            <div className="mb-3 rounded-lg bg-slate-950/50 px-3 py-2 text-sm text-slate-300">
              {selectedFile.name}
            </div>
          )}

          <button
            onClick={onUpload}
            disabled={
              uploadBusy ||
              !selectedFile ||
              !instrument
            }
            className="maistro-solid-btn w-full rounded-lg bg-indigo-500 px-4 py-3 font-semibold text-on-indigo transition hover:bg-fillHover-indigo disabled:cursor-not-allowed disabled:opacity-40"
          >
            {uploadBusy
              ? 'Converting...'
              : !instrument
                ? 'Choose an instrument first'
                : 'Upload & Convert'}
          </button>
        </div>
      </section>
    );
  }

  /*
   * COUNT-IN
   */
  if (countInBusy) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-indigo-400/30 bg-slate-900/60 px-4 py-3">
        <div className="flex items-center gap-1.5">
          <StepBadge
            number="1"
            label="Sheet"
            done
          />

          <StepBadge
            number="2"
            label="Tempo"
            done
          />

          <StepBadge
            number="3"
            label="Practice"
            active
          />
        </div>

        <p className="text-sm text-indigo-200">
          {countInNumber
            ? (
              <>
                Count-in · {timeSignature.label} · {tempo} BPM ·
                starts after {timeSignature.beats} clicks
              </>
            )
            : 'Connecting to the microphone…'}
        </p>

        <p className="text-4xl font-bold tabular-nums text-ink-strong">
          {countInNumber || '…'}
        </p>
      </div>
    );
  }

  /*
   * PRACTICE RUNNING
   */
  if (practiceBusy) {
    // Feedback redesign: one state derivation (getPitchState) feeds
    // the meter, the glyph, the chip text color and the cents color --
    // every piece of the live status region agrees by construction,
    // not by four separate pieces of logic staying in sync by luck.
    const pitchState = getPitchState(
      latestPitch?.cent_diff,
      latestPitch?.confidence,
    );
    const pitchStateColors = PITCH_STATE_CLASSES[pitchState];
    const PitchStateGlyph = PITCH_STATE_GLYPHS[pitchState];
    const pitchStateLabel = {
      'in-tune': 'In Tune',
      sharp: 'Sharp',
      flat: 'Flat',
      wrong: 'Wrong Note',
      'not-heard': 'Not Heard',
    }[pitchState];
    // Not Heard shows no detection-derived readouts: a precise note,
    // Hz or cents figure beside it would contradict the state.
    const notHeard = pitchState === 'not-heard';
    const tuningHint = getTuningHint(instrument, pitchState);
    const showTranspositionLine =
      latestPitch?.written_note &&
      latestPitch?.expected_note &&
      latestPitch.written_note !== latestPitch.expected_note;

    return (
      <div className="flex flex-col gap-3 rounded-2xl border border-slate-800/70 bg-slate-900/60 px-4 py-3">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-1.5">
            <StepBadge
              number="1"
              label="Sheet"
              done
            />

            <StepBadge
              number="2"
              label="Tempo"
              done
            />

            <StepBadge
              number="3"
              label="Practice"
              active
            />
          </div>

          <div className="hidden shrink-0 text-sm text-slate-400 sm:block">
            {practicePaused ? 'Paused' : 'Running'} ·{' '}
            {selectedInstrument?.name || 'Instrument'} · {tempo} BPM
          </div>

          <PracticeProgress />

          {/* Announced once when the countdown appears, not on every
              tick. Always mounted so screen readers pick up the change. */}
          <p role="status" className="sr-only">
            {autoFinishCountdown.secondsLeft !== null
              ? 'The piece has ended and practice is about to finish. Use Keep playing to continue.'
              : ''}
          </p>

          {autoFinishCountdown.secondsLeft !== null && (
            <div className="flex shrink-0 items-center gap-3 rounded-lg border border-indigo-400/30 bg-indigo-500/10 py-1.5 pl-3 pr-1.5">
              <span className="text-sm font-semibold text-indigo-200">
                Finishing in {autoFinishCountdown.secondsLeft}…
              </span>

              <button
                type="button"
                onClick={autoFinishCountdown.keepPlaying}
                className="maistro-solid-btn rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-on-indigo transition hover:bg-fillHover-indigo"
              >
                Keep playing
              </button>
            </div>
          )}

          <div className="flex shrink-0 items-center gap-2">
            <button
              onClick={
                practicePaused
                  ? onResumePractice
                  : onPausePractice
              }
              className="maistro-solid-btn flex h-10 w-10 items-center justify-center rounded-full bg-indigo-500 text-on-indigo transition hover:bg-fillHover-indigo"
              aria-label={
                practicePaused
                  ? 'Resume practice'
                  : 'Pause practice'
              }
              title={
                practicePaused
                  ? 'Resume practice'
                  : 'Pause practice'
              }
            >
              {practicePaused ? (
                <PlayIcon className="h-4 w-4" />
              ) : (
                <PauseIcon className="h-4 w-4" />
              )}
            </button>

            <button
              onClick={onEnd}
              disabled={!session}
              className="maistro-solid-btn flex h-10 w-10 items-center justify-center rounded-full bg-rose-500 text-on-rose transition hover:bg-fillHover-rose disabled:cursor-not-allowed disabled:opacity-60"
              aria-label="Stop practice"
              title="Stop practice"
            >
              <StopIcon className="h-4 w-4" />
            </button>
          </div>
        </div>

        {(latestPitch || error) && (
          <div className="border-t border-slate-800/70 pt-2.5">
            {latestPitch && (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                {/* Column 1 -- played note, fixed width. order-2 on
                    mobile so the meter (column 2) renders first when
                    stacked, per the "meter first" responsive rule;
                    sm:order-none restores natural DOM order (1, 2, 3)
                    once there's room for a row. */}
                <div className="order-2 w-full shrink-0 sm:order-none sm:w-[236px]">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                    Measure {practiceClock.measureNumber} · Beat{' '}
                    {practiceClock.beatInMeasure}
                  </p>

                  <div className="mt-1 flex items-baseline gap-2">
                    <span
                      className={`text-[54px] font-bold leading-none ${notHeard ? 'text-slate-400' : 'text-ink-strong'}`}
                    >
                      {notHeard ? '—' : latestPitch?.note_name || '--'}
                    </span>
                    <span className="text-sm text-slate-400">
                      target {getWrittenNote(latestPitch)}
                    </span>
                  </div>

                  {/* Omitted entirely for a non-transposing instrument
                      (written note === concert note) rather than
                      printing "written A4, concert A4". */}
                  {showTranspositionLine && (
                    <p className="mt-1 text-[11px] text-slate-500">
                      {latestPitch.instrument_label} — written{' '}
                      {latestPitch.written_note}, concert{' '}
                      {latestPitch.expected_note}
                    </p>
                  )}
                </div>

                {/* Column 2 -- the meter, flexible width, first when stacked. */}
                <div className="order-1 min-w-0 flex-1 sm:order-none">
                  <PitchMeter
                    cents={latestPitch?.cent_diff}
                    confidence={latestPitch?.confidence}
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    ±{PITCH_TOLERANCE_CENTS}¢ counts as in tune
                  </p>
                </div>

                {/* Column 3 -- state + cents, fixed width, right-aligned. */}
                <div className="order-3 w-full shrink-0 text-right sm:order-none sm:w-[196px]">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border border-slate-400/25 bg-slate-400/10 px-2.5 py-1 text-xs font-semibold ${pitchStateColors.text}`}
                  >
                    <PitchStateGlyph className="h-[15px] w-[15px]" />
                    {pitchStateLabel}
                  </span>

                  <p
                    className={`mt-1 text-[40px] font-bold leading-none ${pitchStateColors.text}`}
                  >
                    {notHeard ? '—' : cents(latestPitch?.cent_diff)}
                  </p>

                  {tuningHint && (
                    <p className="mt-1 text-[11px] text-slate-500">
                      {tuningHint}
                    </p>
                  )}
                </div>
              </div>
            )}

            {latestPitch && (
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-slate-800/70 pt-2">
                <span>
                  <span className="text-xs text-slate-500">
                    Detected{' '}
                  </span>
                  {/* The hierarchy fix: this is the direct output of
                      the pitch-detection pipeline, so it gets the
                      strongest ink tier in the strip, not the
                      dimmest. */}
                  <span
                    className={`text-[15px] font-semibold ${notHeard ? 'text-slate-400' : 'text-ink-strong'}`}
                  >
                    {notHeard ? '—' : hz(latestPitch?.frequency)}
                  </span>
                </span>

                <span className="text-[13px] text-slate-400">
                  Target {hz(latestPitch?.expected_freq)}
                </span>

                <span className="text-[13px] text-slate-400">
                  Tempo {tempo} BPM
                </span>

                {/* Demoted below the performance data above: a model
                    internal, not something a musician acts on
                    mid-phrase. Kept visible (useful in a demo) but no
                    longer semibold or at the same ink tier. */}
                <span className="ml-auto text-[12px] text-slate-300">
                  Confidence {pct(latestPitch?.confidence)}
                </span>
              </div>
            )}

            {error && (
              <span className="mt-2 inline-block rounded-lg border border-rose-400/20 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-200">
                {String(error)}
              </span>
            )}
          </div>
        )}

        <div className="flex items-center gap-4 border-t border-slate-800/70 pt-2">
          {mistakes.length > 0 && (
            <Popover
              label={`Recent Issues (${mistakes.length})`}
              tone="warning"
            >
              <div className="max-h-40 overflow-auto">
                {mistakes.map((mistake, index) => (
                  <MistakeRow
                    key={`${mistake.timestamp || 'mistake'}-${index}`}
                    mistake={mistake}
                  />
                ))}
              </div>
            </Popover>
          )}

          <Popover label="Session settings">
            <div className="flex flex-wrap gap-2 text-xs">
              <span
                className={`rounded-full px-2.5 py-1 ${enableMetronome
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'bg-slate-800 text-slate-500'
                  }`}
              >
                Metronome {enableMetronome ? 'on' : 'off'}
              </span>

              <span
                className={`rounded-full px-2.5 py-1 ${enableFeedback
                  ? 'bg-sky-500/15 text-sky-300'
                  : 'bg-slate-800 text-slate-500'
                  }`}
              >
                Feedback {enableFeedback ? 'on' : 'off'}
              </span>
            </div>

            <div className="mt-3 border-t border-slate-800 pt-3">
              <AutoFinishToggle
                checked={autoFinish}
                onChange={setAutoFinish}
              />
            </div>
          </Popover>
        </div>
      </div>
    );
  }

  /*
   * TEMPO
   */
  if (!tempoConfirmed) {
    return (
      <div className="flex flex-col gap-2 rounded-2xl border border-slate-800/70 bg-slate-900/60 px-4 py-3">
        {sheetNotice && (
          <div className="rounded-lg border border-sky-400/20 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-200">
            {sheetNotice}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-1.5">
            <StepBadge
              number="1"
              label="Sheet"
              done
            />

            <StepBadge
              number="2"
              label="Tempo"
              active
            />

            <StepBadge
              number="3"
              label="Practice"
            />
          </div>

          <div className="hidden shrink-0 text-sm text-slate-400 sm:block">
            {selectedInstrument?.name || 'Instrument'} ·{' '}
            {timeSignature.label}
          </div>

          <div className="flex min-w-[220px] flex-1 items-center gap-3">
            <span className="shrink-0 text-2xl font-bold tabular-nums text-ink-strong">
              {tempo}
            </span>

            <span className="shrink-0 text-xs text-slate-500">
              BPM
            </span>

            <input
              type="range"
              min="40"
              max="200"
              value={tempo}
              onChange={(e) =>
                setTempo(
                  Number(
                    e.target.value,
                  ),
                )
              }
              className="w-full"
            />
          </div>

          <div className="flex shrink-0 items-center gap-3">
            <button
              onClick={() => {
                setTempoConfirmed(true);
                setSheetNotice(null);
              }}
              className="maistro-solid-btn rounded-lg bg-indigo-500 px-4 py-2 font-semibold text-on-indigo transition hover:bg-fillHover-indigo"
            >
              Confirm Tempo
            </button>

            <button
              onClick={onChangeSheet}
              className="text-sm font-medium text-slate-500 transition hover:text-slate-300"
            >
              Change Sheet
            </button>
          </div>
        </div>
      </div>
    );
  }

  /*
   * READY TO PRACTICE
   */
  const hasRepeatNotice = scoreTimeline.hasRecognizedRepeats;

  const hasDoubleBarNotice =
    !scoreTimeline.hasRecognizedRepeats &&
    scoreTimeline.doubleBarMeasures.length > 0;

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-slate-800/70 bg-slate-900/60 px-4 py-3">
      {sheetNotice && (
        <div className="rounded-lg border border-sky-400/20 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-200">
          {sheetNotice}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5">
          <StepBadge
            number="1"
            label="Sheet"
            done
          />

          <StepBadge
            number="2"
            label="Tempo"
            done
          />

          <StepBadge
            number="3"
            label="Practice"
            active
          />
        </div>

        <div className="hidden shrink-0 text-sm text-slate-400 sm:block">
          {selectedInstrument?.name || 'Instrument'} ·{' '}
          {tempo} BPM · {timeSignature.label}
        </div>

        {(hasRepeatNotice || hasDoubleBarNotice) && (
          <Popover
            label={
              hasRepeatNotice
                ? `${scoreTimeline.totalRepeatCount} repeat${scoreTimeline.totalRepeatCount === 1 ? '' : 's'} detected`
                : 'Double barline detected'
            }
            tone={hasRepeatNotice ? 'info' : 'warning'}
          >
            {hasRepeatNotice ? (
              <div className="text-xs text-sky-200">
                MAIstro found{' '}
                {scoreTimeline.totalRepeatCount}{' '}
                repeat section
                {scoreTimeline.totalRepeatCount === 1
                  ? ''
                  : 's'}.
                {scoreTimeline.inferredRepeatCount > 0 && (
                  <>
                    {' '}
                    {scoreTimeline.inferredRepeatCount}{' '}
                    closing repeat
                    {scoreTimeline.inferredRepeatCount === 1
                      ? ' was'
                      : 's were'}{' '}
                    inferred.
                  </>
                )}
              </div>
            ) : (
              <div className="text-xs text-amber-200">
                A plain double barline was detected at
                measure{' '}
                {scoreTimeline.doubleBarMeasures.join(', ')}
                , but the MusicXML contains no repeat
                instruction.
              </div>
            )}
          </Popover>
        )}

        {mistakes.length > 0 && (
          <Popover
            label={`Recent Issues (${mistakes.length})`}
            tone="warning"
          >
            <div className="max-h-40 overflow-auto">
              {mistakes.map((mistake, index) => (
                <MistakeRow
                  key={`${mistake.timestamp || 'mistake'}-${index}`}
                  mistake={mistake}
                />
              ))}
            </div>
          </Popover>
        )}

        <Popover label="Settings">
          <div className="flex flex-col gap-2 pt-1">
            <label className="flex items-center gap-2 text-sm text-slate-300">
              <input
                type="checkbox"
                checked={enableMetronome}
                onChange={(e) =>
                  setEnableMetronome(e.target.checked)
                }
              />
              Enable metronome
            </label>

            <label className="flex items-center gap-2 text-sm text-slate-300">
              <input
                type="checkbox"
                checked={enableFeedback}
                onChange={(e) =>
                  setEnableFeedback(e.target.checked)
                }
              />
              Enable feedback
            </label>

            {/* Also here so it can be switched off before a session
                starts, not only while one is running. */}
            <AutoFinishToggle
              checked={autoFinish}
              onChange={setAutoFinish}
            />
          </div>
        </Popover>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!isPlaying ? (
            <button
              onClick={onStartPlayback}
              className="maistro-solid-btn flex items-center gap-2 rounded-lg bg-indigo-500 px-3.5 py-2 text-sm font-semibold text-on-indigo transition hover:bg-fillHover-indigo"
            >
              <PlayIcon className="h-3.5 w-3.5" />
              Listen to Reference
            </button>
          ) : (
            <>
              <button
                onClick={
                  isPaused
                    ? onResumePlayback
                    : onPausePlayback
                }
                className="maistro-solid-btn flex h-9 w-9 items-center justify-center rounded-full bg-indigo-500 text-on-indigo transition hover:bg-fillHover-indigo"
                aria-label={
                  isPaused
                    ? 'Resume reference'
                    : 'Pause reference'
                }
                title={
                  isPaused
                    ? 'Resume reference'
                    : 'Pause reference'
                }
              >
                {isPaused ? (
                  <PlayIcon className="h-3.5 w-3.5" />
                ) : (
                  <PauseIcon className="h-3.5 w-3.5" />
                )}
              </button>

              <button
                onClick={stopPlayback}
                className="maistro-solid-btn flex h-9 w-9 items-center justify-center rounded-full bg-rose-500 text-on-rose transition hover:bg-fillHover-rose"
                aria-label="Stop reference"
                title="Stop reference"
              >
                <StopIcon className="h-3.5 w-3.5" />
              </button>
            </>
          )}

          <button
            onClick={onStartWithCountIn}
            disabled={isPlaying}
            className="maistro-solid-btn rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-on-emerald transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Start Practice
          </button>

          <button
            onClick={onChangeTempo}
            className="text-sm font-medium text-slate-500 transition hover:text-slate-300"
          >
            Change Tempo
          </button>

          <button
            onClick={onChangeSheet}
            className="text-sm font-medium text-slate-500 transition hover:text-slate-300"
          >
            Change Sheet
          </button>
        </div>
      </div>

      {error && (
        <div className="flex flex-col gap-2">
          <div className="rounded-lg border border-rose-400/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {String(error)}
          </div>
        </div>
      )}

      <PracticeResultModal
        open={resultModalOpen}
        stats={stats}
        totalMeasures={scoreTimeline.totalMeasures}
        onClose={closeResultModal}
        onStartTargetedPractice={onStartTargetedPractice}
        endedEarly={endedEarlyRef.current}
        wasPaused={wasPausedRef.current}
      />
    </div>
  );
}