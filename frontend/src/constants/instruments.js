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