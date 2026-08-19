import { getInstrumentLabel } from '../constants/instruments.js';

export function pct(value) {
    if (value == null || Number.isNaN(Number(value))) return '--';
    return `${Math.round(Number(value) * 100)}%`;
}

export function hz(value) {
    if (value == null || Number.isNaN(Number(value))) return '--';
    return `${Number(value).toFixed(2)} Hz`;
}

export function statusFromPitch(latestPitch) {
    if (!latestPitch?.frequency) {
        return {
            label: 'Waiting',
            cls: 'bg-slate-700 text-slate-300',
        };
    }

    if (!latestPitch?.expected_freq) {
        return {
            label: 'Listening',
            cls: 'bg-sky-500/20 text-sky-300',
        };
    }

    if (latestPitch?.is_correct === true) {
        return {
            label: 'Correct',
            cls: 'bg-emerald-500/20 text-emerald-300',
        };
    }

    if (
        latestPitch?.is_correct === false &&
        latestPitch?.pitch_direction === 'high'
    ) {
        return {
            label: 'Too High',
            cls: 'bg-rose-500/20 text-rose-300',
        };
    }

    if (
        latestPitch?.is_correct === false &&
        latestPitch?.pitch_direction === 'low'
    ) {
        return {
            label: 'Too Low',
            cls: 'bg-rose-500/20 text-rose-300',
        };
    }

    return {
        label: 'Checking',
        cls: 'bg-amber-500/20 text-amber-300',
    };
}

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