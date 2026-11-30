/**
 * Auto-finish timing (see hooks/useAutoFinish.js). A session finishes
 * on its own only after the score timeline has ended AND no sustained
 * pitch has been heard for AUTO_FINISH_QUIET_MS; a cancellable
 * countdown of AUTO_FINISH_COUNTDOWN_MS then runs before it ends.
 */
export const AUTO_FINISH_QUIET_MS = 3000;

// "Sustained": this many frames in a row at the live confidence gate,
// NOTE_VERDICT_CONFIDENCE_MIN, so a stray blip of room noise does not
// count as playing. Four is the "long enough to be a played sound" length
// the backend also uses (WRONG_MIN_FRAMES in main.py). Raising it much
// further risks ignoring short notes.
export const AUTO_FINISH_MIN_CONFIDENT_FRAMES = 4;

// Frames further apart than this are not "in a row". The backend sends
// nothing at all for silence, so without a limit separate blips would
// add up.
export const AUTO_FINISH_MAX_FRAME_GAP_MS = 200;

export const AUTO_FINISH_COUNTDOWN_MS = 3000;
