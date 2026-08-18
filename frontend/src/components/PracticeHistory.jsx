import { useCallback, useEffect, useState } from 'react';
import { API_BASE } from '../api/client.js';
import { getInstrumentLabel } from '../constants/instruments.js';

function formatDate(dateString) {
    if (!dateString) return '--';

    const date = new Date(dateString);

    if (Number.isNaN(date.getTime())) {
        return '--';
    }

    return date.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    });
}

function formatDuration(startedAt, endedAt) {
    if (!startedAt || !endedAt) {
        return '--';
    }

    const start = new Date(startedAt);
    const end = new Date(endedAt);

    if (
        Number.isNaN(start.getTime()) ||
        Number.isNaN(end.getTime())
    ) {
        return '--';
    }

    const seconds = Math.max(
        0,
        Math.round((end.getTime() - start.getTime()) / 1000),
    );

    if (seconds < 60) {
        return `${seconds}s`;
    }

    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;

    if (remainingSeconds === 0) {
        return `${minutes}m`;
    }

    return `${minutes}m ${remainingSeconds}s`;
}

function formatAccuracy(value) {
    if (
        value == null ||
        Number.isNaN(Number(value))
    ) {
        return '--';
    }

    return `${Math.round(Number(value) * 100)}%`;
}

function formatTimingDrift(value) {
    if (
        value == null ||
        Number.isNaN(Number(value))
    ) {
        return '--';
    }

    return `${Math.round(Number(value))} ms`;
}

function getInstrumentName(session) {
    if (session?.instrument_label) {
        return session.instrument_label;
    }

    if (session?.instrument) {
        return getInstrumentLabel(session.instrument);
    }

    return null;
}

function PracticeSessionCard({ session }) {
    const instrumentName = getInstrumentName(session);

    return (
        <article className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 transition hover:border-slate-700">
            {/* Header */}
            <div className="mb-4 flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h3
                        className="truncate font-semibold text-white"
                        title={session.filename || 'Unknown Sheet'}
                    >
                        {session.filename || 'Unknown Sheet'}
                    </h3>

                    <p className="mt-1 text-xs text-slate-500">
                        {formatDate(session.started_at)}
                    </p>
                </div>

                <span className="shrink-0 rounded-full bg-indigo-500/15 px-2.5 py-1 text-xs font-semibold text-indigo-300">
                    {session.tempo ?? '--'} BPM
                </span>
            </div>

            {/* Instrument information only */}
            {instrumentName && (
                <div className="mb-3 flex items-center justify-between rounded-lg bg-slate-950/60 px-3 py-2">
                    <span className="text-xs text-slate-500">
                        Instrument
                    </span>

                    <span className="text-sm font-medium text-slate-200">
                        {instrumentName}
                    </span>
                </div>
            )}

            {/* Statistics */}
            <div className="grid grid-cols-2 gap-2">
                <div className="rounded-lg bg-slate-950/60 p-3">
                    <p className="text-xs text-slate-500">
                        Accuracy
                    </p>

                    <p className="mt-1 text-lg font-bold text-white">
                        {formatAccuracy(session.pitch_accuracy)}
                    </p>
                </div>

                <div className="rounded-lg bg-slate-950/60 p-3">
                    <p className="text-xs text-slate-500">
                        Mistakes
                    </p>

                    <p className="mt-1 text-lg font-bold text-white">
                        {session.mistakes_count ?? 0}
                    </p>
                </div>

                <div className="rounded-lg bg-slate-950/60 p-3">
                    <p className="text-xs text-slate-500">
                        Timing
                    </p>

                    <p className="mt-1 text-lg font-bold text-white">
                        {formatTimingDrift(session.timing_drift_ms)}
                    </p>
                </div>

                <div className="rounded-lg bg-slate-950/60 p-3">
                    <p className="text-xs text-slate-500">
                        Duration
                    </p>

                    <p className="mt-1 text-lg font-bold text-white">
                        {formatDuration(
                            session.started_at,
                            session.ended_at,
                        )}
                    </p>
                </div>
            </div>

            {/* Session settings */}
            <div className="mt-3 flex flex-wrap gap-2">
                <span
                    className={`rounded-full px-2 py-1 text-xs ${session.enable_metronome
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-slate-800 text-slate-500'
                        }`}
                >
                    Metronome {session.enable_metronome ? 'On' : 'Off'}
                </span>

                <span
                    className={`rounded-full px-2 py-1 text-xs ${session.enable_feedback
                        ? 'bg-sky-500/15 text-sky-300'
                        : 'bg-slate-800 text-slate-500'
                        }`}
                >
                    Feedback {session.enable_feedback ? 'On' : 'Off'}
                </span>
            </div>
        </article>
    );
}

export default function PracticeHistory({
    isOpen,
    onClose,
}) {
    const [sessions, setSessions] = useState([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    const loadHistory = useCallback(async () => {
        if (!isOpen) {
            return;
        }

        setLoading(true);
        setError('');

        try {
            const response = await fetch(
                `${API_BASE}/practice-history`,
            );

            if (!response.ok) {
                throw new Error(
                    `Failed to load practice history (${response.status})`,
                );
            }

            const data = await response.json();

            if (Array.isArray(data)) {
                setSessions(data);
            } else if (Array.isArray(data?.sessions)) {
                setSessions(data.sessions);
            } else {
                setSessions([]);
            }
        } catch (err) {
            console.error('Practice history error:', err);

            setError(
                err?.message ||
                'Failed to load practice history.',
            );
        } finally {
            setLoading(false);
        }
    }, [isOpen]);

    /*
     * Load history whenever the side panel is opened.
     */
    useEffect(() => {
        if (!isOpen) {
            return;
        }

        loadHistory();
    }, [isOpen, loadHistory]);

    /*
     * Close with Escape.
     */
    useEffect(() => {
        if (!isOpen) {
            return undefined;
        }

        function handleKeyDown(event) {
            if (event.key === 'Escape') {
                onClose();
            }
        }

        window.addEventListener(
            'keydown',
            handleKeyDown,
        );

        return () => {
            window.removeEventListener(
                'keydown',
                handleKeyDown,
            );
        };
    }, [isOpen, onClose]);

    return (
        <>
            {/* Backdrop */}
            <div
                className={`fixed inset-0 z-40 bg-black/50 backdrop-blur-sm transition-opacity duration-300 ${isOpen
                    ? 'pointer-events-auto opacity-100'
                    : 'pointer-events-none opacity-0'
                    }`}
                onClick={onClose}
                aria-hidden="true"
            />

            {/* Side panel */}
            <aside
                className={`fixed right-0 top-0 z-50 flex h-screen w-full max-w-md flex-col border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ease-out ${isOpen
                    ? 'translate-x-0'
                    : 'translate-x-full'
                    }`}
                aria-hidden={!isOpen}
            >
                {/* Header */}
                <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-slate-900 px-5 py-4">
                    <div>
                        <h2 className="text-lg font-semibold text-white">
                            Practice History
                        </h2>

                        <p className="mt-0.5 text-xs text-slate-500">
                            Previous practice sessions
                        </p>
                    </div>

                    <button
                        type="button"
                        onClick={onClose}
                        className="flex h-9 w-9 items-center justify-center rounded-lg bg-slate-800 text-xl leading-none text-slate-400 transition hover:bg-slate-700 hover:text-white"
                        aria-label="Close practice history"
                    >
                        ×
                    </button>
                </div>

                {/* Content */}
                <div className="flex-1 overflow-y-auto p-4">
                    {/* Loading */}
                    {loading && (
                        <div className="flex flex-col items-center justify-center py-16">
                            <div className="mb-3 h-7 w-7 animate-spin rounded-full border-2 border-slate-700 border-t-indigo-400" />

                            <p className="text-sm text-slate-500">
                                Loading...
                            </p>
                        </div>
                    )}

                    {/* Error */}
                    {!loading && error && (
                        <div className="rounded-xl border border-rose-500/20 bg-rose-500/10 p-4">
                            <p className="text-sm text-rose-200">
                                {error}
                            </p>

                            <button
                                type="button"
                                onClick={loadHistory}
                                className="mt-3 rounded-lg bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-300 transition hover:bg-slate-700 hover:text-white"
                            >
                                Try Again
                            </button>
                        </div>
                    )}

                    {/* Empty */}
                    {!loading &&
                        !error &&
                        sessions.length === 0 && (
                            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center">
                                <div className="mb-3 text-3xl">
                                    ♪
                                </div>

                                <h3 className="font-semibold text-white">
                                    No Practice Sessions
                                </h3>

                                <p className="mt-2 text-sm text-slate-500">
                                    Completed sessions will appear here.
                                </p>
                            </div>
                        )}

                    {/* Sessions */}
                    {!loading &&
                        !error &&
                        sessions.length > 0 && (
                            <div>
                                <div className="mb-3 flex items-center justify-between">
                                    <p className="text-xs text-slate-500">
                                        {sessions.length}{' '}
                                        {sessions.length === 1
                                            ? 'session'
                                            : 'sessions'}
                                    </p>

                                    <button
                                        type="button"
                                        onClick={loadHistory}
                                        disabled={loading}
                                        className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-400 transition hover:bg-slate-700 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                                    >
                                        Refresh
                                    </button>
                                </div>

                                <div className="space-y-3">
                                    {sessions.map(
                                        (session, index) => (
                                            <PracticeSessionCard
                                                key={
                                                    session.session_id ||
                                                    `${session.started_at}-${index}`
                                                }
                                                session={session}
                                            />
                                        ),
                                    )}
                                </div>
                            </div>
                        )}
                </div>
            </aside>
        </>
    );
}