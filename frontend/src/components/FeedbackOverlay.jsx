import { useMaistroStore } from '../store.js';
import { pct } from '../utils/pitchDisplay.js';

export default function FeedbackOverlay() {
  const { stats, error } = useMaistroStore();

  const hasContent = Boolean(error) || Boolean(stats);

  if (!hasContent) return null;

  return (
    <div className="pointer-events-none fixed bottom-28 right-4 z-50 w-full max-w-sm">
      <div className="pointer-events-auto rounded-2xl border border-slate-700 bg-slate-900/95 p-4 shadow-xl backdrop-blur">
        {error && (
          <div
            className={`rounded-xl border border-rose-400/20 bg-rose-500/10 p-3 text-sm text-rose-200 ${stats ? 'mb-3' : ''
              }`}
          >
            {String(error)}
          </div>
        )}

        {stats && (
          <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/5 p-4">
            <div className="mb-1 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-ink-strong">
                Practice Result
              </h3>

              <span className="text-lg font-bold text-emerald-300">
                {pct(stats.pitch_accuracy)}
              </span>
            </div>

            <p className="text-xs text-slate-400">
              {stats.mistakes_count ?? 0} wrong ·{' '}
              {stats.notes_missed ?? 0} missed ·{' '}
              {stats.timing_drift_ms != null
                ? `${Math.round(stats.timing_drift_ms)}ms drift`
                : '-- drift'}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}