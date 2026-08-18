import { useMaistroStore } from '../store.js';
import { getInstrumentLabel } from '../constants/instruments.js';

function pct(value) {
  if (value == null || Number.isNaN(Number(value))) return '--';
  return `${Math.round(Number(value) * 100)}%`;
}

function hz(value) {
  if (value == null || Number.isNaN(Number(value))) return '--';
  return `${Number(value).toFixed(2)} Hz`;
}

function statusFromPitch(latestPitch) {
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

function getInstrumentName(instrument, latestPitch) {
  // Prefer the label the backend already computed and sent on
  // this pitch update (e.g. "Clarinet · B♭"); fall back to
  // deriving it from the store's instrument id.
  return (
    latestPitch?.instrument_label ||
    (instrument ? getInstrumentLabel(instrument) : '--')
  );
}

function getWrittenNote(latestPitch) {
  return latestPitch?.written_note || '--';
}

function getConcertNote(latestPitch) {
  return latestPitch?.expected_note || '--';
}

function getExpectedFrequency(latestPitch) {
  return latestPitch?.expected_freq;
}

export default function FeedbackOverlay() {
  const {
    latestPitch,
    mistakes,
    stats,
    error,
    instrument,
  } = useMaistroStore();

  const status = statusFromPitch(latestPitch);

  const instrumentName = getInstrumentName(instrument, latestPitch);
  const writtenNote = getWrittenNote(latestPitch);
  const concertNote = getConcertNote(latestPitch);
  const expectedFrequency = getExpectedFrequency(latestPitch);

  const confidence = Math.max(
    0,
    Math.min(1, Number(latestPitch?.confidence || 0)),
  );

  return (
    <section className="rounded-2xl bg-slate-900/80 p-4 shadow-lg">

      {/* Header */}
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold text-white">
            Live Feedback
          </h2>

          {instrumentName !== '--' && (
            <p className="mt-1 text-xs text-slate-400">
              {instrumentName}
            </p>
          )}
        </div>

        <span
          className={`rounded-full px-3 py-1 text-xs font-semibold ${status.cls}`}
        >
          {status.label}
        </span>
      </div>

      {/* Error */}
      {error && (
        <div className="mb-4 rounded-xl border border-rose-400/20 bg-rose-500/10 p-3 text-sm text-rose-200">
          {String(error)}
        </div>
      )}

      {/* Main pitch display */}
      <div className="mb-4 rounded-2xl border border-slate-700 bg-slate-950/40 p-4">

        <div className="grid grid-cols-2 gap-4">

          {/* Played */}
          <div>
            <p className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">
              Played
            </p>

            <p className="text-3xl font-bold text-white">
              {latestPitch?.note_name || '--'}
            </p>

            <p className="mt-1 text-sm text-slate-400">
              {hz(latestPitch?.frequency)}
            </p>
          </div>

          {/* Target */}
          <div className="border-l border-slate-700 pl-4">
            <p className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">
              Target
            </p>

            <p className="text-3xl font-bold text-white">
              {writtenNote}
            </p>

            <p className="mt-1 text-sm text-slate-400">
              Written note
            </p>
          </div>

        </div>

        {/* Concert pitch */}
        <div className="mt-4 flex items-center justify-between border-t border-slate-800 pt-3">
          <div>
            <p className="text-xs uppercase tracking-wide text-slate-500">
              Concert pitch
            </p>

            <p className="text-sm font-semibold text-slate-200">
              {concertNote}
            </p>
          </div>

          <p className="text-sm text-slate-400">
            {hz(expectedFrequency)}
          </p>
        </div>
      </div>

      {/* Status + confidence */}
      <div className="grid grid-cols-2 gap-3">

        <div className="rounded-xl border border-slate-700 p-3">
          <p className="text-xs uppercase tracking-wide text-slate-500">
            Pitch Status
          </p>

          <p className="mt-2 text-lg font-semibold text-white">
            {status.label}
          </p>
        </div>

        <div className="rounded-xl border border-slate-700 p-3">
          <div className="flex items-center justify-between">
            <p className="text-xs uppercase tracking-wide text-slate-500">
              Confidence
            </p>

            <p className="text-sm font-semibold text-white">
              {pct(latestPitch?.confidence)}
            </p>
          </div>

          <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-700">
            <div
              className="h-full rounded-full bg-emerald-400 transition-all duration-200"
              style={{
                width: `${Math.round(confidence * 100)}%`,
              }}
            />
          </div>
        </div>

      </div>

      {/* Mistakes */}
      <div className="mt-3 rounded-xl border border-slate-700 p-3">
        <div className="flex items-center justify-between">
          <p className="text-xs uppercase tracking-wide text-slate-500">
            Mistakes
          </p>

          <p className="text-xl font-bold text-white">
            {mistakes.length}
          </p>
        </div>
      </div>

      {/* Session result */}
      {stats && (
        <div className="mt-4 rounded-xl border border-emerald-400/20 bg-emerald-500/5 p-4">

          <div className="mb-3 flex items-center justify-between">
            <h3 className="font-semibold text-white">
              Practice Result
            </h3>

            <span className="text-lg font-bold text-emerald-300">
              {pct(stats.pitch_accuracy)}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2 text-center">

            <div className="rounded-lg bg-slate-950/40 p-2">
              <p className="text-xs text-slate-500">
                Accuracy
              </p>
              <p className="mt-1 font-semibold text-white">
                {pct(stats.pitch_accuracy)}
              </p>
            </div>

            <div className="rounded-lg bg-slate-950/40 p-2">
              <p className="text-xs text-slate-500">
                Mistakes
              </p>
              <p className="mt-1 font-semibold text-white">
                {stats.mistakes_count ?? mistakes.length}
              </p>
            </div>

            <div className="rounded-lg bg-slate-950/40 p-2">
              <p className="text-xs text-slate-500">
                Timing
              </p>
              <p className="mt-1 font-semibold text-white">
                {stats.timing_drift_ms != null
                  ? `${Math.round(stats.timing_drift_ms)} ms`
                  : '--'}
              </p>
            </div>

          </div>

        </div>
      )}

      {/* Recent issues */}
      <div className="mt-4">

        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">
            Recent Issues
          </h3>

          {mistakes.length > 0 && (
            <span className="text-xs text-slate-500">
              {mistakes.length} logged
            </span>
          )}
        </div>

        <div className="max-h-40 overflow-auto rounded-xl border border-slate-700 p-3">

          {mistakes.length === 0 ? (
            <p className="text-sm text-slate-500">
              No issues yet.
            </p>
          ) : (
            mistakes.map((mistake, index) => (
              <div
                key={`${mistake.timestamp || 'mistake'}-${index}`}
                className="mb-2 last:mb-0 rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-100"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">
                    {mistake.note_name ||
                      mistake.expected_note ||
                      `Note ${mistake.note_index ?? '--'}`}
                  </span>

                  {mistake.pitch_direction && (
                    <span className="text-xs text-rose-300">
                      {mistake.pitch_direction === 'high'
                        ? 'High'
                        : mistake.pitch_direction === 'low'
                          ? 'Low'
                          : mistake.pitch_direction}
                    </span>
                  )}
                </div>

                {mistake.message && (
                  <p className="mt-1 text-xs text-rose-200/70">
                    {mistake.message}
                  </p>
                )}
              </div>
            ))
          )}

        </div>
      </div>

    </section>
  );
}