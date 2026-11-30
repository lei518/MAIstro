import { usePracticeClock } from '../hooks/usePracticeClock.js';

export default function PracticeProgress() {
  const {
    practiceBusy,
    scoreComplete,
    totalBeats,
    progress,
    measureNumber,
    beatInMeasure,
    beatsPerMeasure,
    isTargeted,
    totalMeasures,
    elapsedSeconds,
    totalSeconds,
    formatTime,
  } = usePracticeClock();

  if (totalBeats === 0) {
    return (
      <p className="text-xs text-amber-300/80">
        Could not calculate the score duration from this MusicXML.
      </p>
    );
  }

  return (
    <div
      className="flex min-w-[220px] flex-1 items-center gap-3"
      aria-label="Practice progress"
    >
      <div className="hidden items-center gap-1 sm:flex">
        {Array.from(
          { length: beatsPerMeasure },
          (_, index) => index + 1,
        ).map((beat) => {
          const active =
            practiceBusy &&
            !scoreComplete &&
            beat === beatInMeasure;

          return (
            <span
              key={beat}
              className={[
                'flex h-6 w-6 items-center justify-center rounded-full border text-xs font-bold transition-transform duration-100',
                // border-white/60, not border-indigo-300: same
                // collision as PracticeResultModal.jsx's measure-chip
                // ring -- this border sits on the solid bg-indigo-500
                // fill itself, and indigo-300 inverts to a dark color
                // in light mode.
                active
                  ? 'scale-110 border-white/60 bg-indigo-500 text-on-indigo'
                  : 'border-slate-700 bg-slate-800/70 text-slate-500',
              ].join(' ')}
            >
              {beat}
            </span>
          );
        })}
      </div>

      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center justify-between text-xs text-slate-500">
          <span>
            {scoreComplete
              ? 'Complete'
              : isTargeted
                ? `Measure ${measureNumber} (targeted practice)`
                : `Measure ${measureNumber}/${totalMeasures}`}
          </span>

          <span>
            {formatTime(elapsedSeconds)} / {formatTime(totalSeconds)}
          </span>
        </div>

        <div
          className="h-1.5 overflow-hidden rounded-full bg-slate-800"
          role="progressbar"
          aria-label="Score progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
        >
          <div
            className="h-full rounded-full bg-indigo-500 transition-[width] duration-75 ease-linear"
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>

      <p className="w-10 shrink-0 text-right text-sm font-bold text-ink-strong">
        {Math.round(progress)}%
      </p>
    </div>
  );
}
