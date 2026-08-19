import { useMaistroStore } from '../store.js';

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
        <h1 className="text-base font-semibold tracking-tight text-white">
          MAIstro
        </h1>

        <span className="hidden text-xs text-slate-600 sm:inline">
          AI-powered practice assistant
        </span>
      </div>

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
          <span className="text-slate-700">
            · {session.session_id.slice(0, 6)}
          </span>
        )}
      </div>
    </header>
  );
}