import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useMaistroStore } from '../store.js';
import {
  buildScoreTimeline,
  getScoreStateAtBeat,
} from '../utils/scoreTimeline.js';

function formatTime(seconds) {
  const safeSeconds = Number.isFinite(seconds)
    ? Math.max(0, Math.round(seconds))
    : 0;

  const minutes = Math.floor(safeSeconds / 60);
  const remainingSeconds = safeSeconds % 60;

  return `${minutes}:${String(remainingSeconds).padStart(2, '0')}`;
}

export default function PracticeProgress() {
  const {
    sheet,
    tempo,
    practiceBusy,
  } = useMaistroStore();

  const animationFrameRef = useRef(null);
  const clockRef = useRef(null);

  const [elapsedBeats, setElapsedBeats] = useState(0);
  const [beatInMeasure, setBeatInMeasure] = useState(0);
  const [scoreComplete, setScoreComplete] = useState(false);

  const timeline = useMemo(
    () => buildScoreTimeline(sheet?.musicxml),
    [sheet?.musicxml],
  );

  function cancelAnimation() {
    if (animationFrameRef.current !== null) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
  }

  function resetProgress() {
    cancelAnimation();
    clockRef.current = null;
    setElapsedBeats(0);
    setBeatInMeasure(0);
    setScoreComplete(false);
  }

  useEffect(() => {
    resetProgress();
  }, [sheet?.sheet_id]);

  useEffect(() => {
    function animateProgress() {
      const clock = clockRef.current;

      if (!clock) return;

      const millisecondsPerBeat = 60000 / clock.tempo;

      const nextElapsedBeats = Math.min(
        clock.totalBeats,
        Math.max(
          0,
          (performance.now() - clock.startPerformanceMs) /
          millisecondsPerBeat,
        ),
      );

      setElapsedBeats(nextElapsedBeats);

      const scoreState = getScoreStateAtBeat(
        clock.timeline || timeline,
        nextElapsedBeats,
      );

      setBeatInMeasure(scoreState.beatInMeasure);

      if (
        nextElapsedBeats < clock.totalBeats &&
        clock.running
      ) {
        animationFrameRef.current =
          requestAnimationFrame(animateProgress);
      }
    }

    function handlePracticeStart(event) {
      cancelAnimation();

      const totalBeats =
        Number(event?.detail?.totalBeats) ||
        timeline.totalBeats;

      const eventTempo =
        Number(event?.detail?.tempo) || tempo;

      const startPerformanceMs =
        Number(event?.detail?.startPerformanceMs) ||
        performance.now();

      clockRef.current = {
        running: true,
        totalBeats,
        tempo: eventTempo,
        startPerformanceMs,
        // A Targeted Practice session carries its own stitched
        // timeline (see Controls.jsx buildTargetedTimeline) so beat
        // -> measure mapping reflects the jumped-together segments
        // instead of the full piece. A normal session/reference
        // playback omits it, falling back to the full-piece one.
        timeline: event?.detail?.timeline || timeline,
      };

      setElapsedBeats(0);
      setScoreComplete(false);

      animationFrameRef.current =
        requestAnimationFrame(animateProgress);
    }

    function handleBeat(event) {
      const nextBeatInMeasure =
        Number(event?.detail?.beatInMeasure) || 0;

      setBeatInMeasure(nextBeatInMeasure);
    }

    function handlePause() {
      cancelAnimation();

      const clock = clockRef.current;

      if (!clock) return;

      clock.running = false;
      clock.pausedAtPerformanceMs = performance.now();
    }

    function handleResume() {
      const clock = clockRef.current;

      if (!clock) return;

      const pausedAt =
        clock.pausedAtPerformanceMs ?? performance.now();

      const pausedDurationMs =
        performance.now() - pausedAt;

      // Shift the clock forward by however long we were paused so
      // the elapsed-beats math continues from the same position
      // instead of jumping ahead.
      clock.startPerformanceMs += pausedDurationMs;
      delete clock.pausedAtPerformanceMs;
      clock.running = true;

      cancelAnimation();

      animationFrameRef.current =
        requestAnimationFrame(animateProgress);
    }

    function handleComplete(event) {
      cancelAnimation();

      const completedTotal =
        Number(event?.detail?.totalBeats) ||
        timeline.totalBeats;

      setElapsedBeats(completedTotal);
      setScoreComplete(true);

      if (clockRef.current) {
        clockRef.current.running = false;
      }
    }

    function handleStop() {
      cancelAnimation();

      if (clockRef.current) {
        clockRef.current.running = false;
      }
    }

    window.addEventListener(
      'maistro:practice-reset',
      resetProgress,
    );

    window.addEventListener(
      'maistro:practice-start',
      handlePracticeStart,
    );

    window.addEventListener(
      'maistro:beat',
      handleBeat,
    );

    window.addEventListener(
      'maistro:practice-pause',
      handlePause,
    );

    window.addEventListener(
      'maistro:practice-resume',
      handleResume,
    );

    window.addEventListener(
      'maistro:score-complete',
      handleComplete,
    );

    window.addEventListener(
      'maistro:practice-stop',
      handleStop,
    );

    return () => {
      cancelAnimation();

      window.removeEventListener(
        'maistro:practice-reset',
        resetProgress,
      );

      window.removeEventListener(
        'maistro:practice-start',
        handlePracticeStart,
      );

      window.removeEventListener(
        'maistro:beat',
        handleBeat,
      );

      window.removeEventListener(
        'maistro:practice-pause',
        handlePause,
      );

      window.removeEventListener(
        'maistro:practice-resume',
        handleResume,
      );

      window.removeEventListener(
        'maistro:score-complete',
        handleComplete,
      );

      window.removeEventListener(
        'maistro:practice-stop',
        handleStop,
      );
    };
  }, [timeline, tempo]);

  // While a Targeted Practice session is live, show progress
  // through its stitched timeline (jumped-together segments) rather
  // than the full piece — see handlePracticeStart above.
  const activeTimeline = clockRef.current?.timeline || timeline;

  const totalBeats = activeTimeline.totalBeats;

  const clampedElapsedBeats = Math.min(
    elapsedBeats,
    totalBeats,
  );

  const progress =
    totalBeats > 0
      ? Math.min(
        100,
        (clampedElapsedBeats / totalBeats) * 100,
      )
      : 0;

  const scoreState = getScoreStateAtBeat(
    activeTimeline,
    clampedElapsedBeats,
  );

  const secondsPerBeat =
    tempo > 0 ? 60 / tempo : 0;

  const elapsedSeconds =
    clampedElapsedBeats * secondsPerBeat;

  const totalSeconds =
    totalBeats * secondsPerBeat;

  const displayedBeatInMeasure =
    beatInMeasure || scoreState.beatInMeasure;

  if (totalBeats === 0) {
    return (
      <p className="text-xs text-amber-300/80">
        Could not calculate the score duration from this MusicXML.
      </p>
    );
  }

  return (
    <div
      className="flex min-w-[220px] flex-1 items-center gap-3"
      aria-label="Practice progress"
    >
      <div className="hidden items-center gap-1 sm:flex">
        {Array.from(
          { length: scoreState.beatsPerMeasure },
          (_, index) => index + 1,
        ).map((beat) => {
          const active =
            practiceBusy &&
            !scoreComplete &&
            beat === displayedBeatInMeasure;

          return (
            <span
              key={beat}
              className={[
                'flex h-6 w-6 items-center justify-center rounded-full border text-xs font-bold transition-transform duration-100',
                active
                  ? 'scale-110 border-indigo-300 bg-indigo-500 text-white'
                  : 'border-slate-700 bg-slate-800/70 text-slate-500',
              ].join(' ')}
            >
              {beat}
            </span>
          );
        })}
      </div>

      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center justify-between text-xs text-slate-500">
          <span>
            {scoreComplete
              ? 'Complete'
              : activeTimeline.isTargeted
                ? `Measure ${scoreState.measureNumber} (targeted practice)`
                : `Measure ${scoreState.measureNumber}/${activeTimeline.totalMeasures}`}
          </span>

          <span>
            {formatTime(elapsedSeconds)} / {formatTime(totalSeconds)}
          </span>
        </div>

        <div
          className="h-1.5 overflow-hidden rounded-full bg-slate-800"
          role="progressbar"
          aria-label="Score progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
        >
          <div
            className="h-full rounded-full bg-indigo-500 transition-[width] duration-75 ease-linear"
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>

      <p className="w-10 shrink-0 text-right text-sm font-bold text-white">
        {Math.round(progress)}%
      </p>
    </div>
  );
}