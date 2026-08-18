import { useEffect, useState } from 'react';
import Header from './components/Header.jsx';
import Controls from './components/Controls.jsx';
import ScoreViewer from './components/ScoreViewer.jsx';
import FeedbackOverlay from './components/FeedbackOverlay.jsx';
import PracticeHistory from './components/PracticeHistory.jsx';
import { getHealth } from './api/client.js';
import { useMaistroStore } from './store.js';
import {
  INSTRUMENTS,
  getInstrumentLabel,
} from './constants/instruments.js';

function SheetMetadataCard() {
  const { sheet } = useMaistroStore();

  if (!sheet) return null;

  return (
    <section className="rounded-2xl bg-slate-900/80 p-4 shadow-lg">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="text-xl font-semibold text-white">
            Uploaded Sheet
          </h2>

          <p className="text-sm text-slate-400">
            Ready for practice
          </p>
        </div>

        <div className="grid grid-cols-2 gap-3 text-sm text-slate-300 md:grid-cols-4">
          <div className="rounded-xl border border-slate-700 p-3">
            <p className="text-slate-500">File</p>
            <p className="max-w-[180px] truncate font-semibold text-white">
              {sheet.filename}
            </p>
          </div>

          <div className="rounded-xl border border-slate-700 p-3">
            <p className="text-slate-500">Notes</p>
            <p className="font-semibold text-white">
              {sheet.notes_count}
            </p>
          </div>

          <div className="rounded-xl border border-slate-700 p-3">
            <p className="text-slate-500">Duration</p>
            <p className="font-semibold text-white">
              {sheet.duration_seconds.toFixed(1)} s
            </p>
          </div>

          <div className="rounded-xl border border-slate-700 p-3">
            <p className="text-slate-500">Difficulty</p>
            <p className="font-semibold text-white">
              {sheet.difficulty_label || 'Beginner'}
            </p>

            <p className="text-xs text-slate-400">
              {sheet.estimated_grade ||
                `${(sheet.difficulty_score * 100).toFixed(0)}%`}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function InstrumentSelection({
  selectedInstrument,
  onSelect,
  onContinue,
}) {
  return (
    <section className="mx-auto w-full max-w-4xl rounded-3xl bg-slate-900/80 p-6 shadow-lg md:p-8">
      <div className="mb-8 text-center">
        <p className="mb-2 text-xs font-semibold uppercase tracking-[0.25em] text-indigo-300">
          Instrument
        </p>

        <h1 className="text-3xl font-bold text-white md:text-4xl">
          Choose your instrument
        </h1>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {INSTRUMENTS.map((instrument) => {
          const selected =
            selectedInstrument === instrument.id;

          return (
            <button
              key={instrument.id}
              type="button"
              onClick={() => onSelect(instrument.id)}
              className={`relative rounded-2xl border p-6 text-left transition-all duration-200 ${selected
                ? 'border-indigo-400 bg-indigo-500/10 ring-2 ring-indigo-400/30'
                : 'border-slate-700 bg-slate-950/40 hover:border-slate-500 hover:bg-slate-800/60'
                }`}
            >
              {selected && (
                <div className="absolute right-4 top-4 flex h-6 w-6 items-center justify-center rounded-full bg-indigo-500 text-xs font-bold text-white">
                  ✓
                </div>
              )}

              <div className="mb-8">
                <h2 className="text-xl font-semibold text-white">
                  {instrument.name}
                </h2>

                <p className="mt-1 text-sm text-slate-400">
                  {instrument.subtitle}
                </p>
              </div>

              <div className="rounded-xl bg-slate-900/80 px-4 py-3">
                <p className="text-xs uppercase tracking-wide text-slate-500">
                  Concert pitch
                </p>

                <p className="mt-1 text-lg font-semibold text-indigo-200">
                  {instrument.transposition}
                </p>
              </div>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onContinue}
        disabled={!selectedInstrument}
        className="mt-6 w-full rounded-xl bg-indigo-500 px-5 py-3 font-semibold text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
      >
        Continue
      </button>
    </section>
  );
}

function WelcomePanel({
  selectedInstrument,
  onChangeInstrument,
}) {
  return (
    <section className="flex flex-col justify-center rounded-3xl bg-slate-900/80 p-6 shadow-lg md:p-8">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.25em] text-indigo-300">
            Instrument
          </p>

          <p className="mt-1 text-lg font-semibold text-white">
            {selectedInstrument
              ? getInstrumentLabel(selectedInstrument)
              : 'Not selected'}
          </p>
        </div>

        <button
          type="button"
          onClick={onChangeInstrument}
          className="rounded-lg bg-slate-800 px-3 py-2 text-sm font-medium text-slate-300 transition hover:bg-slate-700 hover:text-white"
        >
          Change
        </button>
      </div>

      <div className="mb-6">
        <p className="mb-2 text-xs font-semibold uppercase tracking-[0.25em] text-indigo-300">
          Practice
        </p>

        <h1 className="text-3xl font-bold leading-tight text-white md:text-4xl">
          Upload your music sheet
        </h1>

        <p className="mt-3 text-sm text-slate-400">
          PNG or JPG • Beginner single-staff melody
        </p>
      </div>

      <div className="grid grid-cols-3 gap-3">
        <div className="rounded-xl border border-slate-700 bg-slate-950/40 p-4">
          <p className="text-sm font-semibold text-white">
            Upload
          </p>

          <p className="mt-1 text-xs text-slate-500">
            Music sheet
          </p>
        </div>

        <div className="rounded-xl border border-slate-700 bg-slate-950/40 p-4">
          <p className="text-sm font-semibold text-white">
            Tempo
          </p>

          <p className="mt-1 text-xs text-slate-500">
            Practice speed
          </p>
        </div>

        <div className="rounded-xl border border-slate-700 bg-slate-950/40 p-4">
          <p className="text-sm font-semibold text-white">
            Practice
          </p>

          <p className="mt-1 text-xs text-slate-500">
            Live feedback
          </p>
        </div>
      </div>
    </section>
  );
}

export default function App() {
  const {
    sheet,
    session,
    practiceBusy,
    stats,
    instrument,
    setInstrument,
    setHealth,
    setError,
  } = useMaistroStore();

  const [instrumentConfirmed, setInstrumentConfirmed] =
    useState(false);

  /*
   * Practice History state
   *
   * This is the state that controls whether the
   * PracticeHistory side panel is open or closed.
   */
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    async function loadHealth() {
      try {
        setHealth(await getHealth());
      } catch (err) {
        setError(
          `Backend health check failed: ${err.message}`,
        );
      }
    }

    loadHealth();

    const id = setInterval(loadHealth, 5000);

    return () => clearInterval(id);
  }, [setHealth, setError]);

  const isWelcomeStep = !sheet;

  const shouldShowFeedback =
    practiceBusy || session || stats;

  /*
   * Shared Header props.
   *
   * This is the important connection:
   *
   * Header button
   *      ↓
   * onOpenHistory
   *      ↓
   * setHistoryOpen(true)
   */
  const header = (
    <Header
      onOpenHistory={() => setHistoryOpen(true)}
    />
  );

  /*
   * Shared Practice History component.
   *
   * It is rendered for every application step so the
   * Practice History button works even before a sheet
   * has been uploaded.
   */
  const practiceHistory = (
    <PracticeHistory
      isOpen={historyOpen}
      onClose={() => setHistoryOpen(false)}
    />
  );

  /*
   * STEP 1 — INSTRUMENT
   */
  if (!instrumentConfirmed) {
    return (
      <main className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950 p-4">
        <div className="mx-auto flex min-h-[calc(100vh-2rem)] max-w-[1700px] flex-col gap-4">
          {header}

          <div className="flex flex-1 items-center justify-center">
            <InstrumentSelection
              selectedInstrument={instrument}
              onSelect={setInstrument}
              onContinue={() => {
                if (!instrument) return;

                setInstrumentConfirmed(true);
              }}
            />
          </div>
        </div>

        {practiceHistory}
      </main>
    );
  }

  /*
   * STEP 2 — UPLOAD
   */
  if (isWelcomeStep) {
    return (
      <main className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950 p-4">
        <div className="mx-auto flex max-w-[1700px] flex-col gap-4">
          {header}

          <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-6 py-8 lg:grid-cols-[1fr_430px]">
            <WelcomePanel
              selectedInstrument={instrument}
              onChangeInstrument={() => {
                setInstrumentConfirmed(false);
              }}
            />

            <Controls />
          </div>
        </div>

        {practiceHistory}
      </main>
    );
  }

  /*
   * STEP 3 — PRACTICE
   */
  return (
    <main className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950 p-4">
      <div className="mx-auto flex max-w-[1700px] flex-col gap-4">
        {header}

        <SheetMetadataCard />

        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_390px]">
          <div className="min-w-0">
            <ScoreViewer />
          </div>

          <div
            className="maistro-right-rail space-y-4 tabular-nums xl:sticky xl:top-4 xl:self-start xl:max-h-[calc(100vh-2rem)] xl:overflow-y-auto xl:overscroll-contain xl:pr-2"
            style={{
              scrollbarGutter: 'stable',
              overflowAnchor: 'none',
            }}
          >
            <Controls />

            <div className="min-h-[420px]">
              {shouldShowFeedback ? (
                <FeedbackOverlay />
              ) : (
                <section className="rounded-2xl bg-slate-900/80 p-4 shadow-lg">
                  <h2 className="mb-2 text-lg font-semibold text-white">
                    Ready
                  </h2>

                  <p className="text-sm text-slate-400">
                    Review the score and start your practice session.
                  </p>
                </section>
              )}
            </div>
          </div>
        </div>
      </div>

      {practiceHistory}
    </main>
  );
}