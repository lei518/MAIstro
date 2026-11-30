import { useEffect } from 'react';
import Header from './components/Header.jsx';
import Controls from './components/Controls.jsx';
import ScoreViewer from './components/ScoreViewer.jsx';
import Sidebar from './components/Sidebar.jsx';
import StartScreen from './components/StartScreen.jsx';
import { getHealth } from './api/client.js';
import { useMaistroStore } from './store.js';

function SheetMetadataCard() {
  const { sheet } = useMaistroStore();

  if (!sheet) return null;

  return (
    <section className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800/70 bg-slate-900/50 px-4 py-2 text-sm">
      <div className="flex min-w-0 items-center gap-2">
        <span
          className="max-w-[220px] truncate font-medium text-ink-strong"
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

export default function App() {
  const { sheet, setHealth, setError } = useMaistroStore();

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

  let stepContent;

  /*
   * STEP 1 — CHOOSE WHAT TO PRACTICE
   *
   * Replaces the old two-gate flow (pick an instrument, then
   * separately upload a sheet). Browsing the library decides both
   * at once — the folder a file is clicked from IS its instrument.
   * Uploading a new file is the only path that still explicitly
   * asks, since a fresh upload has no folder to infer it from —
   * and that ask now lives inline on Controls' own upload screen,
   * not as a separate step before it.
   */
  if (!sheet) {
    stepContent = (
      <div className="flex flex-1 items-center justify-center py-8">
        <StartScreen />
      </div>
    );

    /*
     * STEP 2 — PRACTICE
     */
  } else {
    stepContent = (
      <div className="flex min-w-0 flex-col gap-3 xl:min-h-0 xl:flex-1">
        <SheetMetadataCard />

        {/* Score is the dominant element — it fills whatever
            height is left after Controls' natural height below it. */}
        <div className="min-w-0 xl:min-h-0 xl:flex-1">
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
      {/* Utility sidebar — Practice History and Uploaded Files.
          Deliberately absent (not just hidden) until a sheet is
          active — before that, there's no practice session to
          switch away from and no reason to reach for it yet. */}
      {sheet && <Sidebar />}

      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex min-h-0 min-w-0 w-full max-w-[1600px] flex-1 flex-col gap-4 p-4 md:p-6">
          <Header />

          {stepContent}
        </div>
      </div>
    </div>
  );
}