import { useState } from 'react';
import { loadSheet, removeSheetInstrument } from '../api/client.js';
import { useMaistroStore } from '../store.js';
import { getInstrumentLabel } from '../constants/instruments.js';
import {
    useSheetLibrary,
    groupSheetsByInstrument,
} from '../hooks/useSheetLibrary.js';
import SheetFolder from './SheetFolder.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';

function TrashIcon({ className }) {
    return (
        <svg
            className={className}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
        >
            <path
                d="M5 7h14M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M9 7l1 12a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1l1-12"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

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

function SheetCard({
    sheetItem,
    active,
    busy,
    removing,
    onSelect,
    onRemove,
}) {
    const disabled = busy || removing;

    return (
        <div
            className={`overflow-hidden rounded-lg border transition ${active
                ? 'border-indigo-400/60'
                : 'border-slate-800/70 hover:border-slate-700'
                }`}
        >
            <button
                type="button"
                onClick={() => onSelect(sheetItem)}
                disabled={disabled}
                className={`w-full p-3 text-left transition disabled:cursor-wait disabled:opacity-60 ${active ? 'bg-indigo-500/10' : 'bg-slate-900/50'
                    }`}
            >
                <div className="mb-1.5 flex items-start justify-between gap-2">
                    <h3
                        className="min-w-0 truncate text-sm font-medium text-ink-strong"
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

            {/* Sits below the card's own border as a distinct bar,
          rather than a small icon squeezed into the corner. */}
            <button
                type="button"
                onClick={() => onRemove(sheetItem)}
                disabled={disabled}
                className="flex w-full items-center justify-center gap-1.5 border-t border-slate-800/70 bg-slate-950/40 py-1.5 text-[11px] font-medium text-slate-500 transition hover:bg-rose-500/10 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
            >
                <TrashIcon className="h-3.5 w-3.5" />
                {removing ? 'Removing…' : 'Remove from this folder'}
            </button>
        </div>
    );
}

export default function SheetLibrary({ onSheetSelected }) {
    const {
        sheet,
        practiceBusy,
        setSheet,
        setInstrument,
        setSheetNotice,
        setError,
    } = useMaistroStore();

    const { sheets, loading, error, refresh } =
        useSheetLibrary(true);

    const [loadingSheetId, setLoadingSheetId] = useState(null);
    const [removingKey, setRemovingKey] = useState(null);
    const [selectError, setSelectError] = useState('');
    const [pendingRemoval, setPendingRemoval] = useState(null);

    async function handleSelect(sheetItem) {
        if (practiceBusy) {
            setError(
                'End the current practice session before switching sheets.',
            );
            return;
        }

        setLoadingSheetId(sheetItem.sheet_id);
        setSelectError('');
        setError('');

        try {
            // Use the instrument this file is actually filed under (the
            // folder it was clicked from) — not whatever instrument
            // happens to be selected elsewhere in the app right now.
            // Previously this used the store's current instrument, which
            // meant picking a file out of the Clarinet folder while set
            // up for Flute would silently register it under Flute too.
            setInstrument(sheetItem.instrument);

            const { sheet: loaded, newlyRegisteredInstrument } =
                await loadSheet(
                    sheetItem.sheet_id,
                    sheetItem.instrument,
                );

            setSheetNotice(
                newlyRegisteredInstrument
                    ? `This file is already in your library — now also available under ${getInstrumentLabel(sheetItem.instrument)}.`
                    : `Loaded "${loaded.filename}" from your library.`,
            );

            setSheet(loaded);

            // The selection above may have just registered a new
            // instrument association — refresh so it shows up in the
            // right folder immediately instead of only after a manual
            // Refresh click.
            refresh();

            // Selection is complete — close the panel so the score/
            // controls are immediately visible instead of staying
            // hidden behind the library list.
            onSheetSelected?.();
        } catch (err) {
            const message =
                err?.response?.data?.detail ||
                err?.message ||
                'Failed to load that sheet.';

            setSelectError(message);
            setError(message);
        } finally {
            setLoadingSheetId(null);
        }
    }

    function handleRemove(sheetItem) {
        // The same sheet can appear in more than one folder — count how
        // many so the dialog can warn clearly if this is the last one.
        const folderCount = sheets.filter(
            (item) => item.sheet_id === sheetItem.sheet_id,
        ).length;

        const isLastFolder = folderCount <= 1;

        const message = isLastFolder
            ? `"${sheetItem.filename}" only appears in this one folder. Removing it here will hide the file from your library entirely — your practice history for it stays intact, and re-uploading the same file later will bring it back.`
            : `Remove "${sheetItem.filename}" from the ${getInstrumentLabel(sheetItem.instrument)} folder? It'll stay available in its other folder(s).`;

        setPendingRemoval({ sheetItem, message });
    }

    async function confirmRemoval() {
        if (!pendingRemoval) return;

        const { sheetItem } = pendingRemoval;
        const key = `${sheetItem.sheet_id}:${sheetItem.instrument}`;

        setPendingRemoval(null);
        setRemovingKey(key);
        setSelectError('');
        setError('');

        try {
            const result = await removeSheetInstrument(
                sheetItem.sheet_id,
                sheetItem.instrument,
            );

            if (!result?.removed) {
                const message =
                    'Nothing was removed — this file didn\'t appear to be in that folder on the backend. Try refreshing and checking again.';

                setSelectError(message);
                setError(message);
            }

            refresh();
        } catch (err) {
            const message =
                err?.response?.data?.detail ||
                err?.message ||
                'Failed to remove that file from this folder.';

            setSelectError(message);
            setError(message);
        } finally {
            setRemovingKey(null);
        }
    }

    return (
        <div className="p-3">
            <ConfirmDialog
                open={Boolean(pendingRemoval)}
                title="Remove from folder"
                message={pendingRemoval?.message}
                confirmLabel="Remove"
                onConfirm={confirmRemoval}
                onCancel={() => setPendingRemoval(null)}
            />

            {selectError && (
                <div className="mb-3 rounded-lg border border-rose-500/20 bg-rose-500/10 p-3">
                    <p className="text-xs text-rose-200">{selectError}</p>
                </div>
            )}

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
                        className="mt-2 rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-slate-700 hover:text-ink-strong"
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
                                    removing={
                                        removingKey ===
                                        `${sheetItem.sheet_id}:${sheetItem.instrument}`
                                    }
                                    onSelect={handleSelect}
                                    onRemove={handleRemove}
                                />
                            )}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}