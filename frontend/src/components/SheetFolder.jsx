import { useState } from 'react';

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

function ChevronIcon({ className }) {
    return (
        <svg
            className={className}
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
        >
            <path
                d="M7.5 5L12.5 10L7.5 15"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

/**
 * A single clickable, collapsible folder. Closed by default —
 * pass `defaultOpen` to start a specific folder open (e.g. the one
 * containing the currently active sheet).
 *
 * `renderItem(sheetItem)` lets each consumer render its own card
 * style for the files inside, since the Sidebar panel and the
 * Upload screen's compact tab want different densities.
 */
export default function SheetFolder({
    label,
    sheets,
    defaultOpen = false,
    renderItem,
}) {
    const [open, setOpen] = useState(defaultOpen);

    return (
        <div>
            <button
                type="button"
                onClick={() => setOpen((value) => !value)}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition hover:bg-slate-900/60"
                aria-expanded={open}
            >
                <FolderIcon className="h-4 w-4 shrink-0 text-slate-500" />

                <span className="min-w-0 flex-1 truncate text-xs font-semibold uppercase tracking-wide text-slate-400">
                    {label}
                </span>

                <span className="shrink-0 text-[11px] text-slate-600">
                    {sheets.length}
                </span>

                <ChevronIcon
                    className={`h-3.5 w-3.5 shrink-0 text-slate-600 transition-transform duration-150 ${open ? 'rotate-90' : ''
                        }`}
                />
            </button>

            {open && (
                <div className="mt-1 space-y-2 pl-1">
                    {sheets.length === 0 ? (
                        <p className="rounded-lg border border-dashed border-slate-800/60 px-3 py-2 text-[11px] text-slate-600">
                            No files yet.
                        </p>
                    ) : (
                        sheets.map((sheetItem) => renderItem(sheetItem))
                    )}
                </div>
            )}
        </div>
    );
}