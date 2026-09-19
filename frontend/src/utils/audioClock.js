// Read-only access to Controls.jsx's shared AudioContext clock (see
// ensureClickContext), so anything scheduling against "the same
// clock the musician actually hears" doesn't need its own copy of
// the AudioContext lifecycle.
//
// Why this exists: the metronome clicks, reference-playback tones,
// and count-in clicks are all scheduled using AudioContext.currentTime
// (see playClick/playTone/startMetronomeLoop) — that clock is derived
// from the audio hardware's own sample clock. ScoreViewer's practice
// cursor, however, used to run on requestAnimationFrame +
// performance.now(), a separate clock derived from the system's
// high-resolution timer. The two clocks start in sync but are not the
// same physical clock, and commonly drift apart at a small but
// nonzero rate — sometimes one runs faster, sometimes the other,
// depending on the machine's audio hardware. A cursor (and therefore
// every note_index published for scoring — see playbackPosition.js)
// driven by the wrong one of the two will drift away from what the
// musician is actually hearing and playing to, in either direction,
// and the error grows the longer the session runs. Using this single
// shared clock for both is what actually closes that gap.

let sharedAudioContext = null;

export function registerAudioClock(context) {
  sharedAudioContext = context;
}

// Null only if no AudioContext has been created yet (before the
// first count-in/reference-playback of the app's lifetime) or it's
// currently suspended (paused) — currentTime doesn't advance while
// suspended, which callers can treat as "clock is correctly frozen,"
// not as missing data.
export function getAudioClockTime() {
  return sharedAudioContext ? sharedAudioContext.currentTime : null;
}
