import { useMaistroStore } from '../store.js';
import Popover from './Popover.jsx';
import DisplaySettingsPanel from './DisplaySettingsPanel.jsx';

// Half-filled circle: the usual "contrast" glyph.
function AppearanceIcon({ className }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="8.25" />
      <path d="M12 3.75V20.25" />
      <path
        d="M12 12A8.25 8.25 0 0 0 12 20.25A8.25 8.25 0 0 0 12 3.75Z"
        fill="currentColor"
        stroke="none"
      />
    </svg>
  );
}

export default function Header() {
  const { session, wsStatus, health } = useMaistroStore();

  const connected = wsStatus === 'connected';

  const pitchEngine = health?.audio_state?.pitch_engine;

  const statusTitle = pitchEngine
    ? `WebSocket: ${wsStatus} · Pitch engine: ${pitchEngine}`
    : `WebSocket: ${wsStatus}`;

  return (
    <header className="flex shrink-0 items-baseline justify-between gap-4">
      <div className="flex items-baseline gap-2">
        <h1 className="text-base font-semibold tracking-tight text-ink-strong">
          MAIstro
        </h1>

        <span className="hidden text-xs text-slate-500 sm:inline">
          AI-powered practice assistant
        </span>
      </div>

      <div className="flex items-center gap-4">
        {/* The only entry point to theme/color-vision controls: they
            are global preferences, so they live in the always-mounted
            header rather than in the sheet-only Sidebar. */}
        <Popover
          label={
            // Icon stays inline inside the label's text span so the
            // header's items-baseline row still aligns on the text.
            <>
              <AppearanceIcon className="mr-1.5 inline-block h-3.5 w-3.5 align-text-bottom" />
              Appearance
            </>
          }
          placement="bottom"
          align="right"
        >
          <DisplaySettingsPanel />
        </Popover>

        <div
          className="flex items-center gap-2 text-xs text-slate-500"
          title={statusTitle}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${connected
              ? 'bg-emerald-400'
              : 'bg-slate-600'
              }`}
          />

          {connected ? 'Connected' : 'Offline'}

          {session?.session_id && (
            <span className="text-slate-500">
              · {session.session_id.slice(0, 6)}
            </span>
          )}
        </div>
      </div>
    </header>
  );
}