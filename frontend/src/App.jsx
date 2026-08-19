import { useEffect, useState } from 'react';
import Header from './components/Header.jsx';
import Controls from './components/Controls.jsx';
import ScoreViewer from './components/ScoreViewer.jsx';
import Sidebar from './components/Sidebar.jsx';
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
    <section className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800/70 bg-slate-900/50 px-4 py-2 text-sm">
      <div className="flex min-w-0 items-center gap-2">
        <span
          className="max-w-[220px] truncate font-medium text-white"
          title={sheet.filename}
        >
          {sheet.filename}
        </span>

        <span className="text-slate-600">·</span>

        <span className="text-slate-400">
          {sheet.notes_count} notes
        </span>

        <span className="text-slate-600">·</span>

        <span className="text-slate-400">
          {sheet.duration_seconds.toFixed(1)}s
        </span>
      </div>

      <span className="shrink-0 rounded-full bg-indigo-500/10 px-2.5 py-1 text-xs font-medium text-indigo-300">
        {sheet.difficulty_label || 'Beginner'}
      </span>
    </section>
  );
}

function InstrumentSelection({
  selectedInstrument,
  onSelect,
  onContinue,
}) {
  return (
    <section className="mx-auto w-full max-w-4xl rounded-3xl border border-slate-800/70 bg-slate-900/60 p-6 md:p-8">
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
    <section className="flex flex-col justify-center rounded-3xl border border-slate-800/70 bg-slate-900/60 p-6 md:p-8">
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

      <div>
        <p className="mb-2 text-xs font-semibold uppercase tracking-[0.25em] text-indigo-300">
          Practice
        </p>

        <h1 className="text-3xl font-bold leading-tight text-white md:text-4xl">
          Upload your music sheet
        </h1>

        <p className="mt-3 text-sm text-slate-400">
          PNG or JPG · Beginner single-staff melody
        </p>
      </div>
    </section>
  );
}

export default function App() {
  const {
    sheet,
    instrument,
    setInstrument,
    setHealth,
    setError,
  } = useMaistroStore();

  const [instrumentConfirmed, setInstrumentConfirmed] =
    useState(false);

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

  let stepContent;

  /*
   * STEP 1 — INSTRUMENT
   */
  if (!instrumentConfirmed) {
    stepContent = (
      <div className="flex flex-1 items-center justify-center py-8">
        <InstrumentSelection
          selectedInstrument={instrument}
          onSelect={setInstrument}
          onContinue={() => {
            if (!instrument) return;

            setInstrumentConfirmed(true);
          }}
        />
      </div>
    );

    /*
     * STEP 2 — UPLOAD
     */
  } else if (isWelcomeStep) {
    stepContent = (
      <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-6 py-8 lg:grid-cols-[1fr_430px]">
        <WelcomePanel
          selectedInstrument={instrument}
          onChangeInstrument={() => {
            setInstrumentConfirmed(false);
          }}
        />

        <Controls />
      </div>
    );

    /*
     * STEP 3 — PRACTICE
     */
  } else {
    stepContent = (
      <div className="flex flex-col gap-3 xl:min-h-0 xl:flex-1">
        <SheetMetadataCard />

        {/* Score is the dominant element — it fills whatever
            height is left after Controls' natural height below it. */}
        <div className="xl:min-h-0 xl:flex-1">
          <ScoreViewer />
        </div>

        {/* Controls now docks full-width below the score instead
            of living in a side rail. Errors and post-session
            results render inline within Controls itself now,
            using the bar's own available space. */}
        <div className="shrink-0 tabular-nums">
          <Controls />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950">
      {/* Persistent utility sidebar — Practice History, and (soon)
          Uploaded Files. Sits outside the step flow so it's always
          reachable, even before a sheet is uploaded. */}
      <Sidebar />

      <div className="flex flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex min-h-0 w-full max-w-[1600px] flex-1 flex-col gap-4 p-4 md:p-6">
          <Header />

          {stepContent}
        </div>
      </div>
    </div>
  );
}