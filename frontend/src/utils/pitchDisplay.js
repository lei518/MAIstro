import { getInstrumentLabel } from '../constants/instruments.js';
import {
    PITCH_TOLERANCE_CENTS,
    PITCH_WRONG_NOTE_CENTS,
    NOTE_VERDICT_CONFIDENCE_MIN,
} from '../constants/pitchThresholds.js';

export function pct(value) {
    if (value == null || Number.isNaN(Number(value))) return '--';
    return `${Math.round(Number(value) * 100)}%`;
}

export function hz(value) {
    if (value == null || Number.isNaN(Number(value))) return '--';
    return `${Number(value).toFixed(2)} Hz`;
}

// Signed cent deviation (concert pitch vs. detected) -- see
// backend/main.py's pitch_update "cent_diff". Formats the raw signed
// number only; callers that want "in tune" instead of e.g. "+3¢" for
// a small deviation should check pitch_severity/is_correct (both
// already on the same message) rather than this function re-deriving
// PITCH_TOLERANCE_CENTS as its own separate copy of that threshold.
export function cents(value) {
    if (value == null || Number.isNaN(Number(value))) return '--';

    const rounded = Math.round(Number(value));

    return rounded > 0 ? `+${rounded}¢` : `${rounded}¢`;
}

// Feedback-redesign shared state derivation: the five-way split
// (in-tune / sharp / flat / wrong / not-heard) the PitchMeter, the
// live status region's state chip, and the score glyph overlay's
// mapping all need to agree on. Derived purely from the SAME
// thresholds verdict logic already uses (PITCH_TOLERANCE_CENTS,
// PITCH_WRONG_NOTE_CENTS, NOTE_VERDICT_CONFIDENCE_MIN) -- no new
// numbers, no new logic, just a shared read of existing ones so
// every presentation surface derives the same answer instead of each
// re-deriving its own slightly different version. Returns a bare
// state string, not a color -- callers map state -> Tailwind classes
// themselves, since the right classes differ between a filled needle,
// a pill chip, and plain text.
export function getPitchState(centsValue, confidence) {
    if (
        centsValue == null ||
        confidence == null ||
        confidence < NOTE_VERDICT_CONFIDENCE_MIN
    ) {
        return 'not-heard';
    }

    const abs = Math.abs(centsValue);

    if (abs <= PITCH_TOLERANCE_CENTS) return 'in-tune';

    if (abs <= PITCH_WRONG_NOTE_CENTS) {
        return centsValue > 0 ? 'sharp' : 'flat';
    }

    return 'wrong';
}

// Shared Tailwind class mapping for each getPitchState value, so the
// meter's needle/band, the live status chip, and anything else this
// redesign adds all pick the same family for the same state instead
// of each hand-picking their own. text/bg only -- never a literal
// hex, per the redesign's own constraint.
export const PITCH_STATE_CLASSES = {
    'in-tune': { fill: 'bg-emerald-500', text: 'text-emerald-300', border: 'border-emerald-400/40' },
    sharp: { fill: 'bg-amber-500', text: 'text-amber-300', border: 'border-amber-400/40' },
    flat: { fill: 'bg-amber-500', text: 'text-amber-300', border: 'border-amber-400/40' },
    wrong: { fill: 'bg-rose-500', text: 'text-rose-300', border: 'border-rose-400/40' },
    'not-heard': { fill: 'bg-slate-400', text: 'text-slate-400', border: 'border-slate-500/40' },
};

export function getInstrumentName(instrument, latestPitch) {
    // Prefer the label the backend already computed and sent on this
    // pitch update (e.g. "Clarinet · B♭"); fall back to deriving it
    // from the store's instrument id.
    return (
        latestPitch?.instrument_label ||
        (instrument ? getInstrumentLabel(instrument) : '--')
    );
}

export function getWrittenNote(latestPitch) {
    return latestPitch?.written_note || '--';
}

export function getConcertNote(latestPitch) {
    return latestPitch?.expected_note || '--';
}