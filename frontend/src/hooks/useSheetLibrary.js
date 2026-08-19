import { useCallback, useEffect, useState } from 'react';
import { listSheets } from '../api/client.js';
import { INSTRUMENTS } from '../constants/instruments.js';

/**
 * Groups sheets into one folder per canonical instrument, always
 * returning every instrument's folder (even empty ones) so the
 * library's folder structure exists regardless of content. Any
 * sheet with an unrecognized instrument value (shouldn't normally
 * happen, but covers old data) falls into a trailing "Other" folder
 * instead of being silently dropped.
 */
export function groupSheetsByInstrument(sheets) {
    const byInstrumentId = new Map(
        INSTRUMENTS.map((instrument) => [instrument.id, []]),
    );

    const other = [];

    for (const sheetItem of sheets) {
        const bucket = byInstrumentId.get(sheetItem.instrument);

        if (bucket) {
            bucket.push(sheetItem);
        } else {
            other.push(sheetItem);
        }
    }

    const groups = INSTRUMENTS.map((instrument) => ({
        instrument,
        sheets: byInstrumentId.get(instrument.id),
    }));

    if (other.length > 0) {
        groups.push({ instrument: null, sheets: other });
    }

    return groups;
}

/**
 * Fetches the sheet library. Pass `active=false` to defer fetching
 * until the consumer is actually visible (e.g. a tab that isn't
 * selected yet), so an idle "New Upload" tab doesn't fire a
 * network request nobody asked for.
 */
export function useSheetLibrary(active = true) {
    const [sheets, setSheets] = useState([]);
    const [loading, setLoading] = useState(active);
    const [error, setError] = useState('');

    const refresh = useCallback(async () => {
        setLoading(true);
        setError('');

        try {
            const data = await listSheets();
            setSheets(Array.isArray(data) ? data : []);
        } catch (err) {
            console.error('Sheet library error:', err);

            setError(
                err?.response?.data?.detail ||
                err?.message ||
                'Failed to load your files.',
            );
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!active) return;

        refresh();
    }, [active, refresh]);

    return { sheets, loading, error, refresh };
}