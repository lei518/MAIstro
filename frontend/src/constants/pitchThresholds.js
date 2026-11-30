/**
 * Mirrors backend/settings.py's PITCH_TOLERANCE_CENTS and
 * PITCH_WRONG_NOTE_CENTS, and Controls.jsx's own
 * NOTE_VERDICT_CONFIDENCE_MIN (the live on-score marking gate -- see
 * backend/settings.py's "The four confidence/frame-count thresholds"
 * comment for how this relates to the other two, backend-only
 * confidence gates). These three values are NOT owned here -- this
 * module exists so the presentation layer (PitchMeter, the live
 * status region, the score glyph overlay) can read the SAME numbers
 * display logic already depends on, instead of each guessing its own
 * copy. Changing any of these three values is a verdict-logic change,
 * not a presentation one -- do that in backend/settings.py (the cent
 * thresholds) or here (NOTE_VERDICT_CONFIDENCE_MIN, since it has no
 * backend equivalent), never by editing a display component.
 */
export const PITCH_TOLERANCE_CENTS = 50;
export const PITCH_WRONG_NOTE_CENTS = 100;
export const NOTE_VERDICT_CONFIDENCE_MIN = 0.7;
