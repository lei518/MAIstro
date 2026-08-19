import { useEffect, useMemo, useRef, useState } from 'react';
import PracticeProgress from './PracticeProgress.jsx';
import {
  buildScoreTimeline,
  getScoreStateAtBeat,
} from '../utils/scoreTimeline.js';
import {
  endSession,
  getStats,
  loadSheet,
  openPracticeSocket,
  startSession,
  uploadSheet,
} from '../api/client.js';
import { useMaistroStore } from '../store.js';
import { getInstrument } from '../constants/instruments.js';
import { useSheetLibrary, groupSheetsByInstrument } from '../hooks/useSheetLibrary.js';
import SheetFolder from './SheetFolder.jsx';
import Popover from './Popover.jsx';
import {
  statusFromPitch,
  getWrittenNote,
  pct,
  hz,
} from '../utils/pitchDisplay.js';

let micContext = null;
let micStream = null;
let processor = null;
let source = null;
let activeSocket = null;
let clickContext = null;
let practiceClockGeneration = 0;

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

async function startBrowserMic(ws) {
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

  source =
    micContext.createMediaStreamSource(
      micStream,
    );

  processor =
    micContext.createScriptProcessor(
      2048,
      1,
      1,
    );

  processor.onaudioprocess = (event) => {
    if (
      !ws ||
      ws.readyState !== WebSocket.OPEN ||
      micStreamPaused
    ) {
      return;
    }

    const input =
      event.inputBuffer.getChannelData(0);

    ws.send(
      JSON.stringify({
        type: 'audio_frame',
        sample_rate: micContext.sampleRate,
        audio: Array.from(input),
      }),
    );
  };

  source.connect(processor);
  processor.connect(micContext.destination);
}

function stopBrowserMic() {
  if (processor) {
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

function StepBadge({
  number,
  label,
  active,
  done,
}) {
  return (
    <div
      className={`flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold ${active
        ? 'bg-indigo-500 text-white'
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

  // Upload screen: choose between a previously uploaded file or a
  // fresh one from the device. Defaults to 'device' to preserve the
  // existing single-file-input behavior for first-time uploads.
  const [uploadMode, setUploadMode] = useState('device');
  const [loadingLibrarySheetId, setLoadingLibrarySheetId] =
    useState(null);

  const {
    sheets: librarySheets,
    loading: libraryLoading,
    error: libraryError,
  } = useSheetLibrary(uploadMode === 'library');

  const inputRef = useRef(null);

  // Mirror of isPlaying for cleanup closures that capture an old render.
  const isPlayingRef = useRef(false);

  const [tempoConfirmed, setTempoConfirmed] =
    useState(false);

  const [countInBusy, setCountInBusy] =
    useState(false);

  const [countInNumber, setCountInNumber] =
    useState(null);

  const {
    sheet,
    session,
    tempo,
    enableMetronome,
    enableFeedback,
    uploadBusy,
    practiceBusy,
    practicePaused,
    audioSource,
    stats,
    error,
    instrument,
    isPlaying,
    isPaused,
    latestPitch,
    mistakes,
    setTempo,
    setEnableMetronome,
    setEnableFeedback,
    setSheet,
    setSession,
    setStats,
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

  async function onUpload() {
    const file =
      inputRef.current?.files?.[0];

    if (!instrument) {
      setError(
        'No instrument selected. Please return to instrument setup.',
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

  async function onSelectLibrarySheet(sheetId) {
    if (sheet?.sheet_id === sheetId) return;

    setLoadingLibrarySheetId(sheetId);
    setError('');

    try {
      const loaded = await loadSheet(sheetId);

      setSheet(loaded);
      setTempoConfirmed(false);
    } catch (err) {
      setError(
        err.response?.data?.detail?.message ||
        err.response?.data?.detail ||
        err.message,
      );
    } finally {
      setLoadingLibrarySheetId(null);
    }
  }

  async function openBackendPracticeSession() {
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
      });

    setSession(newSession);

    const ws =
      openPracticeSocket(
        newSession.session_id,
      );

    activeSocket = ws;

    setWsStatus('connecting');

    ws.onopen = async () => {
      setWsStatus('connected');

      if (
        audioSource === 'browser'
      ) {
        await startBrowserMic(ws);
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

      if (
        msg.type ===
        'pitch_update'
      ) {
        setLatestPitch(msg);
      }

      if (
        msg.type === 'mistake'
      ) {
        addMistake(msg);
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
      setWsStatus(
        'disconnected',
      );

      stopBrowserMic();
    };

    ws.onerror = () => {
      setError(
        'WebSocket connection failed.',
      );
    };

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

  async function startMetronomeLoop() {
    stopMetronomeLoop();

    if (
      scoreTimeline.totalBeats <=
      0
    ) {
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
        scoreTimeline.totalBeats -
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
          scoreTimeline,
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
      scoreTimeline.totalBeats *
      secondsPerBeat;

    schedulePracticeEvent(
      'maistro:score-complete',
      {
        totalBeats:
          scoreTimeline.totalBeats,
        tempo,
      },
      completionAudioTime,
      generation,
    );

    return {
      startAudioTime,
      startPerformanceMs,
      totalBeats:
        scoreTimeline.totalBeats,
      tempo,
      beatType:
        scoreTimeline.beatType,
      timeSignature:
        scoreTimeline.timeSignature,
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

  async function onStartWithCountIn() {
    if (!sheet?.sheet_id) {
      setError(
        'Upload and convert a music sheet first.',
      );
      return;
    }

    if (!instrument) {
      setError(
        'No instrument selected. Please return to instrument setup.',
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
    micStreamPaused = false;

    try {
      await ensureClickContext();

      if (
        audioSource === 'browser'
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

      setCountInNumber(null);
      setCountInBusy(false);

      await openBackendPracticeSession();

      setPracticeBusy(true);

      const practiceClock =
        await startMetronomeLoop();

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

  async function onPausePractice() {
    if (!practiceBusy || practicePaused) return;

    micStreamPaused = true;
    pauseMetronomeLoop();

    window.dispatchEvent(
      new CustomEvent('maistro:practice-pause'),
    );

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
      !session?.session_id
    ) {
      return;
    }

    setError('');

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

      setStats({
        ...fullStats,
        ...ended,
      });
    } catch (err) {
      setError(
        err.response?.data?.detail ||
        err.message,
      );
    } finally {
      setPracticeBusy(false);
      setPracticePaused(false);
      setWsStatus(
        'disconnected',
      );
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

    if (inputRef.current) {
      inputRef.current.value = '';
    }

    resetPractice();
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
      <section className="rounded-2xl border border-slate-800/70 bg-slate-900/60 p-5">
        <div className="mb-5 flex flex-wrap gap-2">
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

        <div className="mb-5">
          <h2 className="text-2xl font-semibold text-white">
            Upload Music Sheet
          </h2>

          {selectedInstrument && (
            <p className="mt-1 text-sm text-slate-400">
              {selectedInstrument.name}
            </p>
          )}
        </div>

        <div className="mb-4 flex gap-1 rounded-lg bg-slate-950/50 p-1">
          <button
            type="button"
            onClick={() => setUploadMode('device')}
            className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition ${uploadMode === 'device'
              ? 'bg-indigo-500 text-white'
              : 'text-slate-400 hover:text-slate-200'
              }`}
          >
            New Upload
          </button>

          <button
            type="button"
            onClick={() => setUploadMode('library')}
            className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition ${uploadMode === 'library'
              ? 'bg-indigo-500 text-white'
              : 'text-slate-400 hover:text-slate-200'
              }`}
          >
            Your Files
          </button>
        </div>

        {uploadMode === 'library' ? (
          <div className="rounded-xl border border-slate-800/70 p-4">
            {libraryLoading && (
              <div className="flex flex-col items-center justify-center py-8">
                <div className="mb-3 h-6 w-6 animate-spin rounded-full border-2 border-slate-700 border-t-indigo-400" />
                <p className="text-xs text-slate-500">
                  Loading…
                </p>
              </div>
            )}

            {!libraryLoading && libraryError && (
              <div className="rounded-lg border border-rose-500/20 bg-rose-500/10 p-3 text-xs text-rose-200">
                {libraryError}
              </div>
            )}

            {!libraryLoading && !libraryError && (
              <>
                {librarySheets.length === 0 && (
                  <p className="mb-3 text-xs text-slate-500">
                    No files yet — switch to "New Upload" to
                    add your first sheet.
                  </p>
                )}

                <div className="max-h-72 space-y-0.5 overflow-y-auto">
                  {groupSheetsByInstrument(librarySheets).map(
                    (group) => (
                      <SheetFolder
                        key={group.instrument?.id || 'other'}
                        label={group.instrument?.name || 'Other'}
                        sheets={group.sheets}
                        defaultOpen={group.sheets.some(
                          (item) =>
                            item.sheet_id === sheet?.sheet_id,
                        )}
                        renderItem={(item) => (
                          <button
                            key={item.sheet_id}
                            type="button"
                            onClick={() =>
                              onSelectLibrarySheet(
                                item.sheet_id,
                              )
                            }
                            disabled={
                              loadingLibrarySheetId ===
                              item.sheet_id
                            }
                            className="w-full rounded-lg border border-slate-800/70 bg-slate-900/50 p-3 text-left transition hover:border-slate-700 disabled:cursor-wait disabled:opacity-60"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="min-w-0 truncate text-sm font-medium text-white">
                                {item.filename}
                              </span>

                              <span className="shrink-0 rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400">
                                {item.difficulty_label ||
                                  'Beginner'}
                              </span>
                            </div>

                            <p className="mt-1 text-xs text-slate-500">
                              {item.notes_count} notes ·{' '}
                              {Number(
                                item.duration_seconds,
                              ).toFixed(1)}
                              s
                              {loadingLibrarySheetId ===
                                item.sheet_id &&
                                ' · Loading…'}
                            </p>
                          </button>
                        )}
                      />
                    ),
                  )}
                </div>
              </>
            )}
          </div>
        ) : (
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
              className="w-full rounded-lg bg-indigo-500 px-4 py-3 font-semibold text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {uploadBusy
                ? 'Converting...'
                : 'Upload & Convert'}
            </button>
          </div>
        )}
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
          Count-in · {timeSignature.label} · {tempo} BPM ·
          starts after {timeSignature.beats} clicks
        </p>

        <p className="text-4xl font-bold tabular-nums text-white">
          {countInNumber}
        </p>
      </div>
    );
  }

  /*
   * PRACTICE RUNNING
   */
  if (practiceBusy) {
    const liveStatus = statusFromPitch(latestPitch);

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

          <div className="flex shrink-0 items-center gap-2">
            <button
              onClick={
                practicePaused
                  ? onResumePractice
                  : onPausePractice
              }
              className="flex h-10 w-10 items-center justify-center rounded-full bg-indigo-500 text-white transition hover:bg-indigo-400"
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
              className="flex h-10 w-10 items-center justify-center rounded-full bg-rose-500 text-white transition hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-60"
              aria-label="Stop practice"
              title="Stop practice"
            >
              <StopIcon className="h-4 w-4" />
            </button>
          </div>
        </div>

        {(latestPitch || error) && (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-slate-800/70 pt-2.5 text-xs">
            {latestPitch && (
              <>
                <div>
                  <span className="text-slate-500">Played </span>
                  <span className="font-semibold text-white">
                    {latestPitch?.note_name || '--'}
                  </span>{' '}
                  <span className="text-slate-600">
                    {hz(latestPitch?.frequency)}
                  </span>
                </div>

                <div>
                  <span className="text-slate-500">Target </span>
                  <span className="font-semibold text-white">
                    {getWrittenNote(latestPitch)}
                  </span>
                </div>

                <div>
                  <span className="text-slate-500">Confidence </span>
                  <span className="font-semibold text-white">
                    {pct(latestPitch?.confidence)}
                  </span>
                </div>

                <span
                  className={`rounded-full px-2 py-0.5 font-semibold ${liveStatus.cls}`}
                >
                  {liveStatus.label}
                </span>
              </>
            )}

            {error && (
              <span className="ml-auto rounded-lg border border-rose-400/20 bg-rose-500/10 px-2.5 py-1 text-rose-200">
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
                  <div
                    key={`${mistake.timestamp || 'mistake'}-${index}`}
                    className="mb-2 last:mb-0 rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-100"
                  >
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

                    {mistake.message && (
                      <p className="mt-1 text-xs text-rose-200/70">
                        {mistake.message}
                      </p>
                    )}
                  </div>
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
      <div className="flex flex-wrap items-center gap-4 rounded-2xl border border-slate-800/70 bg-slate-900/60 px-4 py-3">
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
          <span className="shrink-0 text-2xl font-bold tabular-nums text-white">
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
            onClick={() =>
              setTempoConfirmed(true)
            }
            className="rounded-lg bg-indigo-500 px-4 py-2 font-semibold text-white transition hover:bg-indigo-400"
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
                <div
                  key={`${mistake.timestamp || 'mistake'}-${index}`}
                  className="mb-2 last:mb-0 rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-100"
                >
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

                  {mistake.message && (
                    <p className="mt-1 text-xs text-rose-200/70">
                      {mistake.message}
                    </p>
                  )}
                </div>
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
          </div>
        </Popover>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!isPlaying ? (
            <button
              onClick={onStartPlayback}
              className="flex items-center gap-2 rounded-lg bg-indigo-500 px-3.5 py-2 text-sm font-semibold text-white transition hover:bg-indigo-400"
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
                className="flex h-9 w-9 items-center justify-center rounded-full bg-indigo-500 text-white transition hover:bg-indigo-400"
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
                className="flex h-9 w-9 items-center justify-center rounded-full bg-rose-500 text-white transition hover:bg-rose-400"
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
            className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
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

      {(stats || error) && (
        <div className="flex flex-col gap-2">
          {stats && (
            <div className="rounded-lg bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
              Previous session: {pct(stats.pitch_accuracy)}{' '}
              accuracy · {stats.mistakes_count ?? 0} mistakes
              {stats.timing_drift_ms != null
                ? ` · ${Math.round(stats.timing_drift_ms)}ms drift`
                : ''}
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-400/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {String(error)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}