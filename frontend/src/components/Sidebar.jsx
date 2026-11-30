import { useState } from 'react';
import PracticeHistoryPanel from './PracticeHistory.jsx';
import SheetLibrary from './SheetLibrary.jsx';

function HistoryIcon({ className }) {
    return (
        <svg
            className={className}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
        >
            <circle cx="12" cy="12" r="8.25" />
            <path
                d="M12 7.5V12L15 14"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

function FolderIcon({ className }) {
    return (
        <svg
            className={className}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
        >
            <path
                d="M4 6.5C4 5.67 4.67 5 5.5 5H9.5L11.5 7H18.5C19.33 7 20 7.67 20 8.5V17.5C20 18.33 19.33 19 18.5 19H5.5C4.67 19 4 18.33 4 17.5V6.5Z"
                strokeLinejoin="round"
            />
        </svg>
    );
}

function CloseIcon({ className }) {
    return (
        <svg
            className={className}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
        >
            <path
                d="M6 6L18 18M18 6L6 18"
                strokeLinecap="round"
            />
        </svg>
    );
}

const UTILITIES = [
    {
        id: 'history',
        label: 'Practice History',
        icon: HistoryIcon,
    },
    {
        id: 'files',
        label: 'Uploaded Files',
        icon: FolderIcon,
    },
];

export default function Sidebar() {
    const [activePanel, setActivePanel] = useState(null);

    function toggle(utility) {
        if (utility.comingSoon) return;

        setActivePanel((current) =>
            current === utility.id ? null : utility.id,
        );
    }

    const isOpen = Boolean(activePanel);

    return (
        <div className="flex h-full shrink-0">
            {/* Icon rail — always visible */}
            <nav
                className="flex w-14 shrink-0 flex-col items-center gap-1.5 border-r border-slate-800/70 bg-slate-950/70 py-4"
                aria-label="Utilities"
            >
                <div className="mb-3 flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-500 text-xs font-bold text-on-indigo">
                    M
                </div>

                {UTILITIES.map((utility) => {
                    const Icon = utility.icon;
                    const active = activePanel === utility.id;

                    return (
                        <button
                            key={utility.id}
                            type="button"
                            disabled={utility.comingSoon}
                            title={
                                utility.comingSoon
                                    ? `${utility.label} — coming soon`
                                    : utility.label
                            }
                            onClick={() => toggle(utility)}
                            className={`relative flex h-10 w-10 items-center justify-center rounded-xl transition ${active
                                ? 'bg-indigo-500/20 text-indigo-300'
                                : utility.comingSoon
                                    ? 'text-slate-700'
                                    : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
                                }`}
                        >
                            <Icon className="h-5 w-5" />

                            {utility.comingSoon && (
                                <span className="absolute -bottom-0.5 -right-0.5 rounded-full bg-slate-800 px-1 text-[8px] font-semibold leading-tight text-slate-500">
                                    soon
                                </span>
                            )}
                        </button>
                    );
                })}
            </nav>

            {/* Docked panel — mobile: fixed overlay with backdrop.
          md+: pushes content, no backdrop needed since it's inline. */}
            {isOpen && (
                <div
                    className="fixed inset-0 z-40 bg-black/50 md:hidden"
                    onClick={() => setActivePanel(null)}
                    aria-hidden="true"
                />
            )}

            <div
                className={`overflow-hidden border-r border-slate-800/70 bg-slate-950/60 transition-[width] duration-200 ease-out ${isOpen ? 'w-80' : 'w-0'
                    } ${isOpen ? 'fixed inset-y-0 left-14 z-40 md:static' : ''}`}
            >
                <div className="flex h-full w-80 flex-col">
                    <div className="flex shrink-0 items-center justify-between border-b border-slate-800/70 px-4 py-3">
                        <h2 className="text-sm font-semibold text-ink-strong">
                            {UTILITIES.find((u) => u.id === activePanel)?.label}
                        </h2>

                        <button
                            type="button"
                            onClick={() => setActivePanel(null)}
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-800 hover:text-ink-strong"
                            aria-label="Close panel"
                        >
                            <CloseIcon className="h-4 w-4" />
                        </button>
                    </div>

                    <div className="flex-1 overflow-y-auto">
                        {activePanel === 'history' && <PracticeHistoryPanel />}

                        {activePanel === 'files' && (
                            <SheetLibrary
                                onSheetSelected={() => setActivePanel(null)}
                            />
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}