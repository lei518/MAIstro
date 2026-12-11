import { useEffect, useMemo, useRef, useState } from 'react';
import { getPracticeCoach } from '../api/client.js';
import { useMaistroStore } from '../store.js';
import { pct } from '../utils/pitchDisplay.js';
import { CrossGlyph, MissedGlyph } from './PitchGlyphs.jsx';

const RECOMMENDED_LIMIT = 5;

// When more than this share of the notes were missed (nothing heard) or
// unscored (heard too faintly to judge), the result leads with that
// instead of the percentage. Half is where "for most of this session"
// becomes literally true, and where the accuracy figure says more about
// what reached the microphone than about the playing.
const MOSTLY_UNHEARD_SHARE = 0.5;

function rangeToMeasures(start, end) {
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 1 ||
    end < start
  ) {
    return null;
  }

  return Array.from(
    { length: end - start + 1 },
    (_, index) => start + index,
  );
}

// Plain-language names for the MCP tools the coach read, shown under an AI plan.
const COACH_SOURCES = {
  get_session_summary: 'this session',
  list_practice_sessions: 'your recent sessions',
  get_difficult_measures: 'measure-by-measure mistakes',
  compare_sessions: 'a comparison with earlier sessions',
  get_sheet_metadata: 'details of the piece',
};

function describeSources(tools) {
  const names = [...new Set((tools || []).map((t) => COACH_SOURCES[t]).filter(Boolean))];
  if (names.length <= 1) return names[0] || 'your practice data';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * AI Practice Coach (see backend/coach.py). After the session, the backend lets a
 * local AI model read the session through MAIstro's MCP server and write a practice
 * plan. The rule-based results above are never replaced; if the AI is unavailable
 * the backend returns MAIstro's standard rule-based plan instead.
 */
function PracticeCoachCard({ state, plan, onRetry, onPractice, onPreview }) {
  const focus = plan?.focus_measures || [];
  const canRetry =
    plan?.source === 'rules' && (plan?.note || '').startsWith('AI coach unavailable');

  return (
    <section
      aria-live="polite"
      aria-busy={state === 'loading'}
      className="h-full rounded-xl border border-indigo-400/25 bg-indigo-500/[0.06] p-4 [@media(max-height:640px)]:py-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-400">
          Practice Coach
        </h4>
        {state === 'done' && plan && (
          <span className="text-[11px] text-indigo-200/70">
            {plan.source === 'ai' ? 'AI plan' : 'Standard plan'}
          </span>
        )}
      </div>

      {state === 'loading' && (
        <p className="text-sm text-slate-300 motion-safe:animate-pulse">
          Reading your session and writing a practice plan…
        </p>
      )}

      {state === 'error' && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-slate-300">
            The practice plan could not be loaded. Check that the MAIstro backend is running.
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="shrink-0 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700"
          >
            Try again
          </button>
        </div>
      )}

      {state === 'done' && plan && (
        <>
          <p className="text-sm leading-normal text-slate-200">{plan.summary}</p>

          {plan.steps?.length > 0 && (
            <ol className="mt-2.5 list-decimal space-y-1 [@media(max-height:640px)]:space-y-0.5 pl-5 text-sm leading-snug text-slate-300 marker:text-indigo-300">
              {plan.steps.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
          )}

          <p className="mt-2.5 text-xs text-slate-400">
            Suggested tempo for these measures:{' '}
            <span className="font-semibold text-ink-strong">{plan.suggested_tempo} BPM</span>
          </p>

          {plan.encouragement && (
            <p className="mt-2 text-sm text-indigo-100/90">{plan.encouragement}</p>
          )}

          {focus.length > 0 && (
            <button
              type="button"
              onClick={() => onPractice(focus)}
              onMouseEnter={() => onPreview(focus)}
              onFocus={() => onPreview(focus)}
              className="mt-2.5 w-full rounded-lg border border-indigo-400/40 px-3.5 py-2 text-left text-sm font-medium text-indigo-100 transition hover:bg-indigo-500/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
            >
              Practice {focus.length === 1 ? 'measure' : 'measures'} {focus.join(', ')}
            </button>
          )}

          <p className="mt-2.5 text-[11px] leading-snug text-slate-500" title={plan.note || undefined}>
            {plan.source === 'ai'
              ? `Written by a local AI model (${plan.model}) from ${describeSources(plan.tools_used)}.`
              : "The AI coach is offline, so this is MAIstro's standard rule-based plan."}
          </p>

          {canRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="mt-2 text-xs font-medium text-indigo-300 underline-offset-2 hover:text-indigo-200 hover:underline"
            >
              Ask the AI coach again
            </button>
          )}
        </>
      )}
    </section>
  );
}

/**
 * Automatic post-session summary. Shown the moment a practice
 * session ends (see store.js setStats / Controls.jsx onEnd) — the
 * musician never has to ask for it.
 *
 * Also hosts the Targeted Practice picker: recommended measures,
 * a manual measure pick, a continuous range, or declining to
 * continue. See Controls.jsx's onStartTargetedPractice for what
 * each option actually kicks off. Whatever's currently highlighted
 * here is mirrored live onto the score canvas via the store's
 * previewMeasures (see ScoreViewer.jsx).
 */
export default function PracticeResultModal({
  open,
  stats,
  totalMeasures,
  onClose,
  onStartTargetedPractice,
  endedEarly = false,
  wasPaused = false,
}) {
  const setPreviewMeasures = useMaistroStore(
    (state) => state.setPreviewMeasures,
  );

  const [activePicker, setActivePicker] = useState(null);
  const [selectedMeasures, setSelectedMeasures] = useState([]);
  const [rangeStart, setRangeStart] = useState('');
  const [rangeEnd, setRangeEnd] = useState('');

  // AI Practice Coach: fetched once per session when the result opens. The request
  // counter makes sure a slow, stale response never overwrites a newer one.
  const sessionId = stats?.session_id;
  const [coachPlan, setCoachPlan] = useState(null);
  const [coachState, setCoachState] = useState('idle');
  const coachRequestRef = useRef(0);

  function loadCoach(id, refresh) {
    const requestId = ++coachRequestRef.current;
    setCoachState('loading');

    getPracticeCoach(id, refresh)
      .then((data) => {
        if (requestId !== coachRequestRef.current) return;
        setCoachPlan(data);
        setCoachState('done');
      })
      .catch(() => {
        if (requestId !== coachRequestRef.current) return;
        setCoachState('error');
      });
  }

  useEffect(() => {
    if (!open || !sessionId) return undefined;

    setCoachPlan(null);
    loadCoach(sessionId, false);

    return () => {
      coachRequestRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionId]);

  const difficultMeasures = useMemo(
    () => stats?.difficult_measures || [],
    [stats],
  );

  const recommendedMeasures = useMemo(
    () =>
      difficultMeasures
        .map((item) => item.measure)
        .filter(
          (measure) =>
            typeof measure === 'number',
        )
        .slice(0, RECOMMENDED_LIMIT),
    [difficultMeasures],
  );

  useEffect(() => {
    if (!open) return;

    setActivePicker(null);
    setSelectedMeasures(recommendedMeasures);
    setRangeStart('');
    setRangeEnd('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, stats]);

  useEffect(() => {
    if (!open) return undefined;

    function handleKeyDown(event) {
      if (event.key === 'Escape') onClose();
    }

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  // Mirror whatever the musician is currently looking at onto the
  // score canvas, so the sheet highlights/dims live as they browse
  // the picker (before they've committed to anything).
  useEffect(() => {
    if (!open) {
      setPreviewMeasures(null);
      return;
    }

    if (activePicker === 'manual') {
      setPreviewMeasures(
        selectedMeasures.length > 0 ? selectedMeasures : null,
      );
      return;
    }

    if (activePicker === 'range') {
      setPreviewMeasures(
        rangeToMeasures(
          Number(rangeStart),
          Number(rangeEnd),
        ),
      );
      return;
    }

    setPreviewMeasures(
      recommendedMeasures.length > 0
        ? recommendedMeasures
        : null,
    );
  }, [
    open,
    activePicker,
    selectedMeasures,
    rangeStart,
    rangeEnd,
    recommendedMeasures,
    setPreviewMeasures,
  ]);

  useEffect(
    () => () => setPreviewMeasures(null),
    [setPreviewMeasures],
  );

  if (!open || !stats) return null;

  function toggleMeasure(measure) {
    setSelectedMeasures((current) =>
      current.includes(measure)
        ? current.filter((m) => m !== measure)
        : [...current, measure].sort((a, b) => a - b),
    );
  }

  function confirmManualMeasures() {
    if (selectedMeasures.length === 0) return;

    onStartTargetedPractice({
      mode: 'measures',
      measures: selectedMeasures,
    });
  }

  function confirmRange() {
    const start = Number(rangeStart);
    const end = Number(rangeEnd);

    if (!rangeToMeasures(start, end)) return;

    onStartTargetedPractice({
      mode: 'range',
      start_measure: start,
      end_measure: end,
    });
  }

  const measureNumbers = Array.from(
    { length: Math.max(0, totalMeasures || 0) },
    (_, index) => index + 1,
  );

  const rangeValid = Boolean(
    rangeToMeasures(Number(rangeStart), Number(rangeEnd)),
  );

  const unheardNotes =
    (stats.notes_missed ?? 0) + (stats.notes_uncertain ?? 0);

  // A measure-range session is scored only on its own measures (backend
  // db.target_measures), so the share is meaningful for it too.
  const mostlyUnheard =
    stats.notes_total > 0 &&
    unheardNotes / stats.notes_total > MOSTLY_UNHEARD_SHARE;

  // Wide two-column panel: results and next-practice choices on the left, the Practice
  // Coach (the longest text) on the right, so everything fits without scrolling on the
  // 10-inch touchscreen and laptop screens. It stacks into one column on narrow screens.
  // The [@media(max-height:640px)] classes only tighten spacing on short (1024x600) screens.
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-4">
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />

      <div
        className="relative flex max-h-[calc(100vh-1.5rem)] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-label="Practice Result"
      >
        <div className="flex-1 overflow-y-auto p-5 [@media(max-height:640px)]:p-4">
          <h3 className="mb-3 text-base font-semibold text-ink-strong [@media(max-height:640px)]:mb-2">
            Practice Result
          </h3>

          <div className="grid gap-4 md:grid-cols-5">
            {/* Results and next-practice choices */}
            <div className="flex min-w-0 flex-col gap-4 md:col-span-2 [@media(max-height:640px)]:gap-3">
              <div
                className={`rounded-xl border p-4 ${mostlyUnheard
                  ? 'border-amber-400/30 bg-amber-500/10'
                  : 'border-emerald-400/20 bg-emerald-500/5'
                  }`}
              >
                {mostlyUnheard && (
                  <div className="mb-3 border-b border-amber-400/20 pb-3">
                    <p className="text-base font-semibold leading-snug text-ink-strong">
                      MAIstro couldn&apos;t hear your instrument for most of
                      this session
                    </p>

                    <p className="mt-1.5 text-xs text-slate-300">
                      {unheardNotes} of {stats.notes_total} notes were missed
                      or too faint to score. Check that your microphone is
                      connected, allowed to record and close to your
                      instrument.
                    </p>

                    {(endedEarly || wasPaused) && (
                      <p className="mt-1.5 text-xs text-slate-300">
                        This count can also include notes you didn&apos;t reach
                        before stopping, or notes affected by a pause.
                      </p>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between">
                  <span
                    className={mostlyUnheard ? 'text-xs text-slate-400' : 'text-sm text-slate-300'}
                  >
                    Overall Accuracy
                  </span>
                  <span
                    className={mostlyUnheard
                      ? 'text-sm font-medium text-slate-300'
                      : 'text-2xl font-bold text-emerald-300'}
                  >
                    {pct(stats.pitch_accuracy)}
                  </span>
                </div>

                {/* The reported figure is a point estimate between two equally-defensible
                    treatments of an unscored note (counted wrong vs. counted correct),
                    not a ground truth -- shown as a bound, not just a point, with the
                    unscored count that makes the gap between them meaningful. */}
                {stats.notes_uncertain > 0 && (
                  <p className="mt-0.5 text-xs text-slate-400">
                    {stats.notes_uncertain} of {stats.notes_total} notes unscored
                    {stats.pitch_accuracy_lower_bound != null &&
                      stats.pitch_accuracy_upper_bound != null && (
                        <>
                          {' '}
                          · range {pct(stats.pitch_accuracy_lower_bound)}–
                          {pct(stats.pitch_accuracy_upper_bound)}
                        </>
                      )}
                  </p>
                )}

                {/* Wrong and missed are separate problems (pitch vs. timing) with
                    separate marks on the score -- the glyphs here are the same
                    shapes, so this line doubles as the key to those marks: red ×
                    = wrong note, grey hollow ring = missed note. Both already
                    count against Overall Accuracy above. */}
                <p className="mt-1 flex flex-wrap items-center gap-x-1 text-xs text-slate-400">
                  <CrossGlyph className="h-3 w-3 text-rose-300" />
                  <span>{stats.mistakes_count ?? 0} wrong</span>
                  <span aria-hidden="true">·</span>
                  <MissedGlyph className="h-3 w-3 text-slate-300" />
                  <span>{stats.notes_missed ?? 0} missed</span>
                  {stats.timing_drift_ms != null && (
                    <span>· {Math.round(stats.timing_drift_ms)}ms drift</span>
                  )}
                </p>

                {/*
                 * Attempt tracking (see StatsResponse in backend/schemas.py). Shown only when the
                 * backend actually computed it (notes_correct is null under the legacy
                 * MAISTRO_STATS_MODE=frame scoring, which has no concept of "attempted"). A
                 * skipped note already lowers Overall Accuracy above (its denominator is every
                 * note in the piece, not just the ones played) -- this row exists so that when
                 * accuracy dips, the musician can tell at a glance whether it is from playing
                 * notes wrong or from not attempting them at all, rather than treating both as
                 * the same kind of mistake.
                 */}
                {stats.notes_correct != null && stats.notes_missed > 0 && (
                  <dl className="mt-3 flex justify-between gap-4 border-t border-emerald-400/10 pt-3 text-xs">
                    <div>
                      <dt className="text-slate-400">Correct Attempted Notes</dt>
                      <dd className="mt-0.5 font-semibold text-ink-strong">
                        {stats.notes_correct} out of {stats.notes_attempted}
                      </dd>
                    </div>

                    <div className="text-right">
                      <dt className="text-slate-400">Missed Notes</dt>
                      <dd className="mt-0.5 font-semibold text-amber-300">
                        {stats.notes_missed}
                      </dd>
                    </div>
                  </dl>
                )}
              </div>

              <div>
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  Most Incorrect Measures
                </h4>

                {difficultMeasures.length === 0 ? (
                  <p className="text-xs text-slate-400">
                    {mostlyUnheard
                      ? 'Not enough was heard to pick out difficult measures.'
                      : 'No particularly difficult measures — nice work.'}
                  </p>
                ) : (
                  <ul className="flex flex-wrap gap-1.5">
                    {difficultMeasures
                      .slice(0, RECOMMENDED_LIMIT)
                      .map((item) => (
                        <li
                          key={String(item.measure)}
                          className="rounded-full border border-rose-400/20 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-200"
                        >
                          Measure {item.measure} · {item.mistakes} wrong
                          {item.missed > 0 && ` · ${item.missed} missed`}
                        </li>
                      ))}
                  </ul>
                )}
              </div>

              <div className="border-t border-slate-800 pt-4">
                <h4 className="mb-2.5 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  Practice Specific Measures or Range
                </h4>

                {activePicker === null && (
                  <div className="flex flex-col gap-1.5">
                    {recommendedMeasures.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          onStartTargetedPractice({
                            mode: 'measures',
                            measures: recommendedMeasures,
                          })
                        }
                        onMouseEnter={() =>
                          setPreviewMeasures(recommendedMeasures)
                        }
                        className="maistro-solid-btn rounded-lg bg-indigo-500 px-3.5 py-2.5 text-left text-sm font-semibold text-on-indigo transition hover:bg-fillHover-indigo active:scale-[0.98]"
                      >
                        Practice recommended measures
                        {/* text-on-indigo, full opacity -- not /80: see
                            DisplaySettingsPanel.jsx's matching hint.
                            on-indigo's margin over the real indigo-500
                            fill is already thin in two theme/mode
                            combos, and any opacity below 100% drops
                            both under AA. */}
                        <span className="mt-0.5 block text-xs font-normal text-on-indigo">
                          {recommendedMeasures
                            .map((m) => `Measure ${m}`)
                            .join(', ')}
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setActivePicker('manual')}
                      className="rounded-lg bg-slate-800 px-3.5 py-2.5 text-left text-sm font-medium text-slate-200 transition hover:bg-slate-700 active:bg-slate-600"
                    >
                      Manually select specific measures
                    </button>

                    <button
                      type="button"
                      onClick={() => setActivePicker('range')}
                      className="rounded-lg bg-slate-800 px-3.5 py-2.5 text-left text-sm font-medium text-slate-200 transition hover:bg-slate-700 active:bg-slate-600"
                    >
                      Select a continuous range
                    </button>

                    <button
                      type="button"
                      onClick={onClose}
                      className="mt-1 rounded-lg px-3.5 py-2 text-left text-sm font-medium text-slate-500 transition hover:text-slate-300"
                    >
                      Don't continue practicing
                    </button>
                  </div>
                )}

                {activePicker === 'manual' && (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-xs text-slate-400">
                      <span>
                        {selectedMeasures.length} measure
                        {selectedMeasures.length === 1 ? '' : 's'}{' '}
                        selected
                      </span>

                      {selectedMeasures.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setSelectedMeasures([])}
                          className="font-medium text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline"
                        >
                          Clear
                        </button>
                      )}
                    </div>

                    <div className="grid max-h-44 grid-cols-8 gap-1 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/40 p-1.5">
                      {measureNumbers.map((measure) => {
                        const selected =
                          selectedMeasures.includes(measure);

                        return (
                          <button
                            key={measure}
                            type="button"
                            onClick={() => toggleMeasure(measure)}
                            aria-pressed={selected}
                            className={`rounded-md py-1 text-xs font-medium transition ${
                              selected
                                // ring-white/60, not ring-indigo-300: this ring sits ON the
                                // solid bg-indigo-500 button itself, same collision as the
                                // text-indigo-100/80 hint fixed elsewhere -- indigo-300
                                // inverts to a dark color in light mode, which would make
                                // the ring nearly invisible against this same indigo-500 fill.
                                ? 'bg-indigo-500 text-on-indigo ring-1 ring-inset ring-white/60'
                                : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700 active:bg-slate-600'
                            }`}
                          >
                            {measure}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {activePicker === 'range' && (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-end gap-2">
                      <label className="flex-1 text-xs text-slate-400">
                        Start measure
                        <input
                          type="number"
                          min="1"
                          max={totalMeasures || undefined}
                          value={rangeStart}
                          onChange={(event) =>
                            setRangeStart(event.target.value)
                          }
                          placeholder="e.g. 5"
                          className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-ink-strong placeholder:text-slate-500 focus:border-indigo-400 focus:outline-none focus:ring-1 focus:ring-indigo-400"
                        />
                      </label>

                      <span className="pb-2.5 text-slate-500">
                        –
                      </span>

                      <label className="flex-1 text-xs text-slate-400">
                        End measure
                        <input
                          type="number"
                          min="1"
                          max={totalMeasures || undefined}
                          value={rangeEnd}
                          onChange={(event) =>
                            setRangeEnd(event.target.value)
                          }
                          placeholder="e.g. 10"
                          className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-ink-strong placeholder:text-slate-500 focus:border-indigo-400 focus:outline-none focus:ring-1 focus:ring-indigo-400"
                        />
                      </label>
                    </div>

                    {!rangeValid &&
                      (rangeStart !== '' || rangeEnd !== '') && (
                        <p className="text-xs text-amber-300/80">
                          Enter a valid range — end must be the same
                          as or after the start measure.
                        </p>
                      )}
                  </div>
                )}

                {activePicker !== null && (
                  <div className="mt-3 flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setActivePicker(null)}
                      className="rounded-lg bg-slate-800 px-3.5 py-2 text-sm font-medium text-slate-300 transition hover:bg-slate-700"
                    >
                      Back
                    </button>

                    <button
                      type="button"
                      disabled={
                        activePicker === 'manual'
                          ? selectedMeasures.length === 0
                          : !rangeValid
                      }
                      onClick={
                        activePicker === 'manual'
                          ? confirmManualMeasures
                          : confirmRange
                      }
                      className="maistro-solid-btn rounded-lg bg-indigo-500 px-3.5 py-2 text-sm font-semibold text-on-indigo transition hover:bg-fillHover-indigo disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Start Practice
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Practice Coach gets the wider column: it holds the most text. */}
            <div className="min-w-0 md:col-span-3">
              <PracticeCoachCard
                state={coachState}
                plan={coachPlan}
                onRetry={() => sessionId && loadCoach(sessionId, true)}
                onPreview={(measures) => setPreviewMeasures(measures)}
                onPractice={(measures) =>
                  onStartTargetedPractice({
                    mode: 'measures',
                    measures,
                  })
                }
              />
            </div>
          </div>
        </div>

      </div>
    </div>
  );
}
