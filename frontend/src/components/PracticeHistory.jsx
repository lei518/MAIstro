import { useEffect, useState } from 'react';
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
        hour: 'numeric',
        minute: '2-digit',
    });
}

function formatDuration(startedAt, endedAt) {
    if (!startedAt || !endedAt) return '--';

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

    if (seconds < 60) return `${seconds}s`;

    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;

    return remainingSeconds === 0
        ? `${minutes}m`
        : `${minutes}m ${remainingSeconds}s`;
}

function formatAccuracy(value) {
    if (value == null || Number.isNaN(Number(value))) {
        return '--';
    }

    return `${Math.round(Number(value) * 100)}%`;
}

function formatTimingDrift(value) {
    if (value == null || Number.isNaN(Number(value))) {
        return '--';
    }

    return `${Math.round(Number(value))}ms`;
}

function getInstrumentName(session) {
    if (session?.instrument_label) return session.instrument_label;
    if (session?.instrument) return getInstrumentLabel(session.instrument);
    return null;
}

function PracticeSessionCard({ session }) {
    const instrumentName = getInstrumentName(session);

    // Only surface a setting when it deviates from the expected
    // default (on) — flagging every "as expected" state is noise.
    const flags = [];

    if (!session.enable_metronome) flags.push('Metronome off');
    if (!session.enable_feedback) flags.push('Feedback off');

    return (
        <article className="rounded-lg border border-slate-800/70 bg-slate-900/50 p-3 transition hover:border-slate-700">
            <div className="mb-1.5 flex items-start justify-between gap-2">
                <h3
                    className="min-w-0 truncate text-sm font-medium text-ink-strong"
                    title={session.filename || 'Unknown sheet'}
                >
                    {session.filename || 'Unknown sheet'}
                </h3>

                <span className="shrink-0 text-xs font-semibold text-indigo-300">
                    {formatAccuracy(session.pitch_accuracy)}
                </span>
            </div>

            <p className="text-xs text-slate-500">
                {formatDate(session.started_at)}
                {instrumentName && <> · {instrumentName}</>}
                {session.tempo != null && <> · {session.tempo} BPM</>}
            </p>

            <p className="mt-2 text-xs text-slate-400">
                {session.mistakes_count ?? 0} wrong ·{' '}
                {session.notes_missed ?? 0} missed ·{' '}
                {formatTimingDrift(session.timing_drift_ms)} drift ·{' '}
                {formatDuration(session.started_at, session.ended_at)}
            </p>

            {flags.length > 0 && (
                <p className="mt-1.5 text-xs text-amber-300/80">
                    {flags.join(' · ')}
                </p>
            )}
        </article>
    );
}

export default function PracticeHistory() {
    const [sessions, setSessions] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    async function loadHistory() {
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
                err?.message || 'Failed to load practice history.',
            );
        } finally {
            setLoading(false);
        }
    }

    // The panel only mounts when the sidebar opens it, so fetch once
    // on mount rather than watching an isOpen prop.
    useEffect(() => {
        loadHistory();
    }, []);

    return (
        <div className="p-3">
            {loading && (
                <div className="flex flex-col items-center justify-center py-14">
                    <div className="mb-3 h-6 w-6 animate-spin rounded-full border-2 border-slate-700 border-t-indigo-400" />
                    <p className="text-xs text-slate-500">Loading…</p>
                </div>
            )}

            {!loading && error && (
                <div className="rounded-lg border border-rose-500/20 bg-rose-500/10 p-3">
                    <p className="text-xs text-rose-200">{error}</p>

                    <button
                        type="button"
                        onClick={loadHistory}
                        className="mt-2 rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-slate-700 hover:text-ink-strong"
                    >
                        Try again
                    </button>
                </div>
            )}

            {!loading && !error && sessions.length === 0 && (
                <div className="rounded-lg border border-slate-800/70 bg-slate-900/40 p-6 text-center">
                    <div className="mb-2 text-2xl">♪</div>

                    <p className="text-sm font-medium text-ink-strong">
                        No sessions yet
                    </p>

                    <p className="mt-1 text-xs text-slate-500">
                        Completed sessions will appear here.
                    </p>
                </div>
            )}

            {!loading && !error && sessions.length > 0 && (
                <div>
                    <div className="mb-2 flex items-center justify-between px-0.5">
                        <p className="text-xs text-slate-500">
                            {sessions.length}{' '}
                            {sessions.length === 1 ? 'session' : 'sessions'}
                        </p>

                        <button
                            type="button"
                            onClick={loadHistory}
                            className="text-xs font-medium text-slate-500 transition hover:text-slate-300"
                        >
                            Refresh
                        </button>
                    </div>

                    <div className="space-y-2">
                        {sessions.map((session, index) => {
                            // Visible break (feedback-states follow-up item 1d): the
                            // accuracy figures above and below this line were computed
                            // under different definitions of "correct" -- see backend/
                            // db.py's "Accuracy formula versioning" comment. Every
                            // number in this list is already recomputed live under
                            // TODAY's formula (get_practice_history), so there's no
                            // actual jump in the numbers shown -- this is a disclosure
                            // of when the methodology changed, not a correction to a
                            // number. Sessions is newest-first, so the break renders
                            // right before the first (reading downward) session whose
                            // stats_version differs from the one just above it.
                            const previous = sessions[index - 1];
                            const showBreak =
                                index > 0 &&
                                session.stats_version !==
                                    previous?.stats_version;

                            return (
                                <div
                                    key={
                                        session.session_id ||
                                        `${session.started_at}-${index}`
                                    }
                                >
                                    {showBreak && (
                                        <div className="my-3 flex items-center gap-2 px-0.5">
                                            <div className="h-px flex-1 bg-slate-800/70" />
                                            <p className="text-[11px] text-slate-500">
                                                Accuracy methodology updated
                                                above this line
                                            </p>
                                            <div className="h-px flex-1 bg-slate-800/70" />
                                        </div>
                                    )}

                                    <PracticeSessionCard session={session} />
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
        </div>
    );
}