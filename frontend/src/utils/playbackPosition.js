// Shared, non-reactive channel for "which note is under the practice
// cursor right now."
//
// Written every animation frame by ScoreViewer's cursor clock
// (runCursorClock) — the same repeat-aware, Targeted-Practice-aware
// computation that already drives the visible cursor via
// moveCursorToIndex, so noteIndex here is BY CONSTRUCTION identical
// to "the note index under the visual cursor." Read by Controls.jsx
// right before it sends each microphone frame, so the backend scores
// pitch against exactly what the musician is looking at, instead of
// a value the server derives from its own elapsed-time clock (which
// can't see repeats, Targeted Practice segment jumps, or anything
// that happened between when this frame was captured and when it
// happens to arrive over the network).
//
// Deliberately outside React state and the Zustand store: this
// updates at animation-frame rate (~60/sec) and nothing needs a
// re-render from it — see ScoreViewer.jsx / Controls.jsx for the
// only two call sites.

let current = {
  noteIndex: null,
  elapsedBeats: 0,
  updatedAtMs: 0,
};

export function setPlaybackPosition(position) {
  current = position;
}

export function getPlaybackPosition() {
  return current;
}

// Called whenever there's no meaningful "current note" to report:
// before a session's cursor clock has started, once a piece has
// played past its final note (see runCursorClock — deliberately NOT
// held on the last note; holding it was the source of the backend's
// matching end-of-piece bug), and on session/sheet reset.
export function clearPlaybackPosition() {
  current = {
    noteIndex: null,
    elapsedBeats: 0,
    updatedAtMs: 0,
  };
}
