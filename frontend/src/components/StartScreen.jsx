import { useState } from 'react';
import Controls from './Controls.jsx';
import SheetFolder from './SheetFolder.jsx';
import { loadSheet } from '../api/client.js';
import { useMaistroStore } from '../store.js';
import {
    useSheetLibrary,
    groupSheetsByInstrument,
} from '../hooks/useSheetLibrary.js';

function formatDate(dateString) {
    if (!dateString) return '--';

    const date = new Date(dateString);

    if (Number.isNaN(date.getTime())) {
        return '--';
    }

    return date.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    });
}

function formatDuration(seconds) {
    const safe = Number(seconds);

    if (!Number.isFinite(safe) || safe <= 0) return '--';

    const minutes = Math.floor(safe / 60);
    const remainingSeconds = Math.round(safe % 60);

    return minutes > 0
        ? `${minutes}m ${remainingSeconds}s`
        : `${remainingSeconds}s`;
}

export default function StartScreen() {
    const { instrument, setSheet, setInstrument, setSheetNotice, setError } =
        useMaistroStore();

    const [mode, setMode] = useState('browse');

    const { sheets, loading, error, refresh } =
        useSheetLibrary(mode === 'browse');

    const [loadingSheetId, setLoadingSheetId] = useState(null);

    async function handleSelect(sheetItem) {
        setLoadingSheetId(sheetItem.sheet_id);
        setError('');

        try {
            // Picking a file out of a folder decides the instrument too —
            // that's the whole point of not asking separately anymore.
            setInstrument(sheetItem.instrument);

            const { sheet: loaded } = await loadSheet(
                sheetItem.sheet_id,
                sheetItem.instrument,
            );

            setSheetNotice(
                `Loaded "${loaded.filename}" from your library.`,
            );

            setSheet(loaded);
        } catch (err) {
            setError(
                err?.response?.data?.detail ||
                err?.message ||
                'Failed to load that sheet.',
            );
        } finally {
            setLoadingSheetId(null);
        }
    }

    if (mode === 'upload') {
        return (
            <div className="mx-auto flex w-full max-w-2xl flex-col gap-3 py-3">
                <button
                    type="button"
                    onClick={() => setMode('browse')}
                    className="self-start text-sm font-medium text-slate-500 transition hover:text-slate-300"
                >
                    ← Back to your library
                </button>

                {/* Controls' own !sheet branch owns the entire upload
            experience, including asking for an instrument if one
            isn't already set — no need to duplicate that here. */}
                <Controls />
            </div>
        );
    }

    return (
        <div className="mx-auto w-full max-w-2xl py-4">
            <div className="mb-6 text-center">
                <p className="mb-2 text-xs font-semibold uppercase tracking-[0.25em] text-indigo-300">
                    Practice
                </p>

                <h1 className="text-3xl font-bold text-ink-strong md:text-4xl">
                    Choose what to practice
                </h1>

                <p className="mt-2 text-sm text-slate-400">
                    Pick a sheet from your library, or upload something new.
                </p>
            </div>

            <button
                type="button"
                onClick={() => setMode('upload')}
                className="mb-6 flex w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-700 bg-slate-900/40 px-4 py-4 text-sm font-semibold text-slate-300 transition hover:border-indigo-400 hover:text-ink-strong"
            >
                + Upload New Sheet
            </button>

            <div className="rounded-2xl border border-slate-800/70 bg-slate-900/60 p-4">
                {loading && (
                    <div className="flex flex-col items-center justify-center py-10">
                        <div className="mb-3 h-6 w-6 animate-spin rounded-full border-2 border-slate-700 border-t-indigo-400" />
                        <p className="text-xs text-slate-500">
                            Loading your library…
                        </p>
                    </div>
                )}

                {!loading && error && sheets.length === 0 && (
                    <div className="rounded-lg border border-rose-500/20 bg-rose-500/10 p-3">
                        <p className="text-xs text-rose-200">{error}</p>

                        <button
                            type="button"
                            onClick={refresh}
                            className="mt-2 rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-slate-700 hover:text-ink-strong"
                        >
                            Try again
                        </button>
                    </div>
                )}

                {!loading && !error && (
                    <div className="space-y-0.5">
                        {groupSheetsByInstrument(sheets).map((group) => (
                            <SheetFolder
                                key={group.instrument?.id || 'other'}
                                label={group.instrument?.name || 'Other'}
                                sheets={group.sheets}
                                defaultOpen={
                                    group.instrument?.id === instrument &&
                                    group.sheets.length > 0
                                }
                                renderItem={(sheetItem) => (
                                    <button
                                        key={sheetItem.sheet_id}
                                        type="button"
                                        onClick={() => handleSelect(sheetItem)}
                                        disabled={
                                            loadingSheetId === sheetItem.sheet_id
                                        }
                                        className="w-full rounded-lg border border-slate-800/70 bg-slate-900/50 p-3 text-left transition hover:border-slate-700 disabled:cursor-wait disabled:opacity-60"
                                    >
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="min-w-0 truncate text-sm font-medium text-ink-strong">
                                                {sheetItem.filename}
                                            </span>

                                            <span className="shrink-0 rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400">
                                                {sheetItem.difficulty_label ||
                                                    'Beginner'}
                                            </span>
                                        </div>

                                        <p className="mt-1 text-xs text-slate-500">
                                            {formatDate(sheetItem.uploaded_at)} ·{' '}
                                            {sheetItem.notes_count} notes ·{' '}
                                            {formatDuration(
                                                sheetItem.duration_seconds,
                                            )}
                                            {loadingSheetId === sheetItem.sheet_id &&
                                                ' · Loading…'}
                                        </p>
                                    </button>
                                )}
                            />
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}