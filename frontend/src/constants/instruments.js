/**
 * Canonical instrument list.
 *
 * These `id` values MUST match the keys used on the backend in
 * main.py's INSTRUMENT_TRANSPOSE_SEMITONES / INSTRUMENT_LABELS,
 * and the Literal[...] values in schemas.py's StartSessionRequest.
 *
 * Previously the frontend had three different spellings of these
 * ids scattered across App.jsx, Controls.jsx, and schemas.py
 * ('clarinet_bb' vs 'clarinet' vs 'alto_saxophone_eb' vs
 * 'alto_sax_eb'), which caused /session/start to reject every
 * instrument except flute. Import from here instead of redefining
 * the list anywhere else.
 */
export const INSTRUMENTS = [
    {
        id: 'flute',
        name: 'Flute',
        subtitle: 'Non-transposing',
        transposition: 'C → C',
    },
    {
        id: 'clarinet_bb',
        name: 'Clarinet',
        subtitle: 'B♭',
        transposition: 'C → B♭',
    },
    {
        id: 'alto_sax_eb',
        name: 'Alto Saxophone',
        subtitle: 'E♭',
        transposition: 'C → E♭',
    },
];

export function getInstrument(id) {
    return INSTRUMENTS.find((item) => item.id === id) || null;
}

/**
 * Per-instrument tuning correction, feedback-redesign work: "push the
 * barrel in" is right for a clarinet and wrong for a flute, so the
 * live status hint has to pick an instrument-specific action rather
 * than ship one instrument's wording for all three. Shortening the
 * effective tube length (pushing the named part further in) raises
 * pitch; lengthening it (pulling out) lowers pitch -- the same
 * direction for all three instruments, only the part named changes.
 */
const TUNING_HINTS = {
    flute: {
        sharp: 'Pull the headjoint out',
        flat: 'Push the headjoint in',
    },
    clarinet_bb: {
        sharp: 'Pull the barrel out',
        flat: 'Push the barrel in',
    },
    alto_sax_eb: {
        sharp: 'Pull the mouthpiece out',
        flat: 'Push the mouthpiece in',
    },
};

/**
 * `direction` is 'sharp' or 'flat' (see utils/pitchDisplay.js
 * getPitchState) -- null for any other state, since "in tune",
 * "wrong note" and "not heard" aren't tuning adjustments.
 */
export function getTuningHint(instrumentId, direction) {
    return TUNING_HINTS[instrumentId]?.[direction] || null;
}

/**
 * Human-readable label for an instrument id, e.g.
 * "Clarinet · B♭". Falls back to '--' for unknown/missing ids.
 */
export function getInstrumentLabel(id) {
    const instrument = getInstrument(id);

    if (!instrument) return '--';

    return instrument.subtitle === 'Non-transposing'
        ? instrument.name
        : `${instrument.name} · ${instrument.subtitle}`;
}