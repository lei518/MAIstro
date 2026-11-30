import { INSTRUMENTS } from '../constants/instruments.js';

/**
 * Instrument picker cards for the upload screen. This is the only
 * place this component is used — deliberately no size variants or
 * unused prop flexibility, since that complexity was previously
 * silently going unapplied.
 */
export default function InstrumentPicker({
    selectedInstrument,
    onSelect,
}) {
    return (
        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            {INSTRUMENTS.map((instrument) => {
                const selected = selectedInstrument === instrument.id;

                return (
                    <button
                        key={instrument.id}
                        type="button"
                        onClick={() => onSelect(instrument.id)}
                        className={`relative rounded-xl border p-3 text-left transition-all duration-200 ${selected
                            ? 'border-indigo-400 bg-indigo-500/10 ring-2 ring-indigo-400/30'
                            : 'border-slate-700 bg-slate-950/40 hover:border-slate-500 hover:bg-slate-800/60'
                            }`}
                    >
                        {selected && (
                            <div className="absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-full bg-indigo-500 text-[10px] font-bold text-on-indigo">
                                ✓
                            </div>
                        )}

                        <div className="mb-2">
                            <h3 className="text-sm font-semibold text-ink-strong">
                                {instrument.name}
                            </h3>

                            <p className="text-xs text-slate-400">
                                {instrument.subtitle}
                            </p>
                        </div>

                        <div className="rounded-lg bg-slate-900/80 px-2 py-1.5">
                            <p className="text-[10px] uppercase tracking-wide text-slate-500">
                                Concert pitch
                            </p>

                            <p className="text-sm font-semibold text-indigo-200">
                                {instrument.transposition}
                            </p>
                        </div>
                    </button>
                );
            })}
        </div>
    );
}