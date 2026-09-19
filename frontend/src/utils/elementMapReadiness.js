// Tracks whether ScoreViewer's note_index -> SVG element map (see
// buildNoteIndexElementMap) has finished being built for the
// currently rendered sheet.
//
// Part B2 of the real-time latency work: if a practice session could
// start before this map exists, the very first wrong-note verdicts
// would have nothing to paint onto — either silently dropped (see
// the miss-warning in flushPendingVerdictPaints) or only visible
// once the map finally appears, well after the note was actually
// played, which would look exactly like the "first bar is slower"
// symptom Part B is about. Session start awaits this (see
// Controls.jsx onStartWithCountIn) instead of assuming OSMD finished
// rendering in time.

let ready = false;
let readyAtMs = null;
const waiters = [];

export function markElementMapNotReady() {
  ready = false;
  readyAtMs = null;
}

export function markElementMapReady() {
  ready = true;
  readyAtMs = performance.now();

  const pending = waiters.splice(0, waiters.length);
  pending.forEach((resolve) => resolve(readyAtMs));
}

export function isElementMapReady() {
  return ready;
}

export function getElementMapReadyAtMs() {
  return readyAtMs;
}

// Resolves immediately with the readiness timestamp if already
// ready; otherwise waits up to timeoutMs for markElementMapReady().
// Resolves with null on timeout rather than rejecting — a session
// that can't get a ready element map should still be allowed to
// start (scoring/marking degrades, but the musician isn't blocked
// entirely), just with the timeout logged as a real problem.
export function waitForElementMapReady(timeoutMs = 3000) {
  if (ready) return Promise.resolve(readyAtMs);

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const index = waiters.indexOf(settle);
      if (index !== -1) waiters.splice(index, 1);
      resolve(null);
    }, timeoutMs);

    function settle(value) {
      clearTimeout(timer);
      resolve(value);
    }

    waiters.push(settle);
  });
}
