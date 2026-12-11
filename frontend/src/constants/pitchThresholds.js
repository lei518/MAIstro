/**
 * The per-note verdict thresholds. They are owned by backend/settings.py
 * (PITCH_TOLERANCE_CENTS, PITCH_WRONG_NOTE_CENTS, NOTE_VERDICT_CONFIDENCE_MIN,
 * NOTE_VERDICT_CONSECUTIVE_WRONG, NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE -- see
 * the "Per-note verdict" comment there), which also scores the practice
 * result with them. The values below are only defaults until a session
 * starts: the session-start response carries the backend's values in
 * config.verdict_thresholds, and Controls.jsx passes them to
 * applyVerdictThresholds. They are `let` exports, so every importer (the
 * live marking in Controls.jsx, PitchMeter, the live status region,
 * useAutoFinish) reads the updated value through the ES module live binding.
 * Change a value in backend/settings.py (or its env var), never here or in a
 * display component.
 */
export let PITCH_TOLERANCE_CENTS = 50;
export let PITCH_WRONG_NOTE_CENTS = 100;
export let NOTE_VERDICT_CONFIDENCE_MIN = 0.7;
export let NOTE_VERDICT_CONSECUTIVE_WRONG = 2;
export let NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE = 2;

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : fallback;
}

export function applyVerdictThresholds(thresholds) {
  if (!thresholds) return;

  PITCH_TOLERANCE_CENTS = finiteOr(
    thresholds.pitch_tolerance_cents,
    PITCH_TOLERANCE_CENTS,
  );
  PITCH_WRONG_NOTE_CENTS = finiteOr(
    thresholds.pitch_wrong_note_cents,
    PITCH_WRONG_NOTE_CENTS,
  );
  NOTE_VERDICT_CONFIDENCE_MIN = finiteOr(
    thresholds.note_verdict_confidence_min,
    NOTE_VERDICT_CONFIDENCE_MIN,
  );
  NOTE_VERDICT_CONSECUTIVE_WRONG = finiteOr(
    thresholds.note_verdict_consecutive_wrong,
    NOTE_VERDICT_CONSECUTIVE_WRONG,
  );
  NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE = finiteOr(
    thresholds.note_verdict_consecutive_out_of_tune,
    NOTE_VERDICT_CONSECUTIVE_OUT_OF_TUNE,
  );
}
