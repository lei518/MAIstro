import { useState } from 'react';

/**
 * A lightweight collapsible section. Secondary info (settings,
 * extended stats, notices) lives inside one of these so the primary
 * screen stays uncluttered, with detail one click away.
 */
export default function Disclosure({
    label,
    defaultOpen = false,
    tone = 'default',
    children,
    className = '',
}) {
    const [open, setOpen] = useState(defaultOpen);

    const toneClasses =
        tone === 'warning'
            ? 'text-amber-300/90 hover:text-amber-200'
            : tone === 'info'
                ? 'text-sky-300/90 hover:text-sky-200'
                : 'text-slate-500 hover:text-slate-300';

    return (
        <div className={className}>
            <button
                type="button"
                onClick={() => setOpen((value) => !value)}
                className={`flex w-full items-center justify-between gap-2 py-1 text-left text-xs font-medium transition ${toneClasses}`}
                aria-expanded={open}
            >
                <span>{label}</span>

                <svg
                    className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''
                        }`}
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                >
                    <path
                        d="M5 7.5L10 12.5L15 7.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                </svg>
            </button>

            {open && <div className="mt-2">{children}</div>}
        </div>
    );
}