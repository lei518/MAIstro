import { useEffect, useRef, useState } from 'react';
import {
  AUTO_FINISH_COUNTDOWN_MS,
  AUTO_FINISH_MAX_FRAME_GAP_MS,
  AUTO_FINISH_MIN_CONFIDENT_FRAMES,
  AUTO_FINISH_QUIET_MS,
} from '../constants/autoFinish.js';
import { NOTE_VERDICT_CONFIDENCE_MIN } from '../constants/pitchThresholds.js';

const TICK_MS = 100;

/**
 * Decides when a practice session is over without the musician
 * pressing Stop. Two signals are required:
 *   1. 'maistro:score-complete' -- the timeline ran out, and
 *   2. a quiet period with no sustained pitch, judged from the
 *      'maistro:pitch-frame' events (see constants/autoFinish.js).
 * The first alone is not enough: a musician behind the cursor is still
 * playing at 100%. A full piece and Targeted Practice are treated
 * alike; for the latter the timeline is just the selected measures.
 *
 * onFinish must be the same handler the Stop button uses.
 *
 * The quiet period is timed from the later of score completion, the
 * last sustained pitch, and the moment this (re)arms (resume, or the
 * setting being switched on), so it can never fire the instant any of
 * those happens.
 */
export function useAutoFinish({ enabled, sessionActive, paused, onFinish }) {
  const [scoreComplete, setScoreComplete] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(null);

  const scoreCompleteRef = useRef(false);
  const quietSinceRef = useRef(0);
  const countdownStartRef = useRef(null);
  // Set by "Keep playing"; the next sustained pitch clears it.
  const heldRef = useRef(false);
  const confidentRunRef = useRef(0);
  const lastConfidentAtRef = useRef(0);

  // The interval below outlives renders, so call the latest handler.
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  function clearCountdown() {
    countdownStartRef.current = null;
    setSecondsLeft(null);
  }

  useEffect(() => {
    function reset() {
      scoreCompleteRef.current = false;
      heldRef.current = false;
      confidentRunRef.current = 0;
      setScoreComplete(false);
      clearCountdown();
    }

    function handleComplete() {
      scoreCompleteRef.current = true;
      quietSinceRef.current = performance.now();
      setScoreComplete(true);
    }

    function handlePitchFrame(event) {
      if (!(event.detail?.confidence >= NOTE_VERDICT_CONFIDENCE_MIN)) {
        confidentRunRef.current = 0;
        return;
      }

      const now = performance.now();
      const inARow =
        now - lastConfidentAtRef.current <= AUTO_FINISH_MAX_FRAME_GAP_MS;

      confidentRunRef.current = inARow ? confidentRunRef.current + 1 : 1;
      lastConfidentAtRef.current = now;

      if (confidentRunRef.current < AUTO_FINISH_MIN_CONFIDENT_FRAMES) return;

      quietSinceRef.current = now;
      heldRef.current = false;
      clearCountdown();
    }

    const listeners = [
      ['maistro:practice-reset', reset],
      ['maistro:practice-start', reset],
      ['maistro:practice-stop', reset],
      ['maistro:score-complete', handleComplete],
      ['maistro:pitch-frame', handlePitchFrame],
    ];

    listeners.forEach(([name, handler]) =>
      window.addEventListener(name, handler),
    );

    return () => {
      listeners.forEach(([name, handler]) =>
        window.removeEventListener(name, handler),
      );
    };
  }, []);

  // Reference playback also dispatches score-complete, hence
  // sessionActive.
  const armed = enabled && sessionActive && !paused && scoreComplete;

  useEffect(() => {
    if (!armed) return undefined;

    quietSinceRef.current = performance.now();

    const intervalId = window.setInterval(() => {
      if (heldRef.current) return;

      const now = performance.now();

      if (now - quietSinceRef.current < AUTO_FINISH_QUIET_MS) return;

      // Timed from the first tick that shows it, so a stalled main
      // thread cannot skip the visible countdown.
      if (countdownStartRef.current === null) {
        countdownStartRef.current = now;
      }

      const remainingMs =
        AUTO_FINISH_COUNTDOWN_MS - (now - countdownStartRef.current);

      if (remainingMs > 0) {
        setSecondsLeft(Math.ceil(remainingMs / 1000));
        return;
      }

      window.clearInterval(intervalId);
      onFinishRef.current();
    }, TICK_MS);

    return () => {
      window.clearInterval(intervalId);
      clearCountdown();
    };
  }, [armed]);

  function keepPlaying() {
    heldRef.current = true;
    clearCountdown();
  }

  return {
    secondsLeft,
    keepPlaying,
    hasScoreCompleted: () => scoreCompleteRef.current,
  };
}
