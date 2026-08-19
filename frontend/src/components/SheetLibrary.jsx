import { useState } from 'react';
import { loadSheet } from '../api/client.js';
import { useMaistroStore } from '../store.js';
import {
    useSheetLibrary,
    groupSheetsByInstrument,
} from '../hooks/useSheetLibrary.js';
import SheetFolder from './SheetFolder.jsx';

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

function SheetCard({ sheetItem, active, busy, onSelect }) {
    return (
        <button
            type="button"
            onClick={() => onSelect(sheetItem.sheet_id)}
            disabled={busy}
            className={`w-full rounded-lg border p-3 text-left transition disabled:cursor-wait disabled:opacity-60 ${active
                ? 'border-indigo-400/60 bg-indigo-500/10'
                : 'border-slate-800/70 bg-slate-900/50 hover:border-slate-700'
                }`}
        >
            <div className="mb-1.5 flex items-start justify-between gap-2">
                <h3
                    className="min-w-0 truncate text-sm font-medium text-white"
                    title={sheetItem.filename}
                >
                    {sheetItem.filename}
                </h3>

                {active && (
                    <span className="shrink-0 text-xs font-semibold text-indigo-300">
                        Active
                    </span>
                )}
            </div>

            <p className="text-xs text-slate-500">
                {formatDate(sheetItem.uploaded_at)} ·{' '}
                {sheetItem.notes_count} notes ·{' '}
                {formatDuration(sheetItem.duration_seconds)}
            </p>

            <span className="mt-2 inline-block rounded-full bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-400">
                {sheetItem.difficulty_label || 'Beginner'}
            </span>

            {busy && (
                <span className="ml-2 inline-block text-[11px] text-slate-500">
                    Loading…
                </span>
            )}
        </button>
    );
}

export default function SheetLibrary() {
    const { sheet, practiceBusy, setSheet, setError } =
        useMaistroStore();

    const { sheets, loading, error, refresh } =
        useSheetLibrary(true);

    const [loadingSheetId, setLoadingSheetId] = useState(null);

    async function handleSelect(sheetId) {
        if (practiceBusy) {
            setError(
                'End the current practice session before switching sheets.',
            );
            return;
        }

        if (sheet?.sheet_id === sheetId) return;

        setLoadingSheetId(sheetId);
        setError('');

        try {
            const loaded = await loadSheet(sheetId);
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

    return (
        <div className="p-3">
            {loading && (
                <div className="flex flex-col items-center justify-center py-14">
                    <div className="mb-3 h-6 w-6 animate-spin rounded-full border-2 border-slate-700 border-t-indigo-400" />
                    <p className="text-xs text-slate-500">Loading…</p>
                </div>
            )}

            {!loading && error && sheets.length === 0 && (
                <div className="rounded-lg border border-rose-500/20 bg-rose-500/10 p-3">
                    <p className="text-xs text-rose-200">{error}</p>

                    <button
                        type="button"
                        onClick={refresh}
                        className="mt-2 rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-slate-700 hover:text-white"
                    >
                        Try again
                    </button>
                </div>
            )}

            {!loading && !error && (
                <div className="space-y-0.5">
                    <div className="flex items-center justify-between px-0.5">
                        <p className="text-xs text-slate-500">
                            {sheets.length}{' '}
                            {sheets.length === 1 ? 'file' : 'files'}
                        </p>

                        <button
                            type="button"
                            onClick={refresh}
                            className="text-xs font-medium text-slate-500 transition hover:text-slate-300"
                        >
                            Refresh
                        </button>
                    </div>

                    {groupSheetsByInstrument(sheets).map((group) => (
                        <SheetFolder
                            key={group.instrument?.id || 'other'}
                            label={group.instrument?.name || 'Other'}
                            sheets={group.sheets}
                            defaultOpen={group.sheets.some(
                                (sheetItem) =>
                                    sheetItem.sheet_id === sheet?.sheet_id,
                            )}
                            renderItem={(sheetItem) => (
                                <SheetCard
                                    key={sheetItem.sheet_id}
                                    sheetItem={sheetItem}
                                    active={
                                        sheet?.sheet_id === sheetItem.sheet_id
                                    }
                                    busy={
                                        loadingSheetId === sheetItem.sheet_id
                                    }
                                    onSelect={handleSelect}
                                />
                            )}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}