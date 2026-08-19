import { useEffect, useRef, useState } from 'react';

export default function Popover({
    label,
    tone = 'default',
    panelClassName = '',
    children,
}) {
    const [open, setOpen] = useState(false);
    const rootRef = useRef(null);

    useEffect(() => {
        if (!open) return undefined;

        function handleClickOutside(event) {
            if (
                rootRef.current &&
                !rootRef.current.contains(event.target)
            ) {
                setOpen(false);
            }
        }

        function handleEscape(event) {
            if (event.key === 'Escape') setOpen(false);
        }

        document.addEventListener('mousedown', handleClickOutside);
        document.addEventListener('keydown', handleEscape);

        return () => {
            document.removeEventListener(
                'mousedown',
                handleClickOutside,
            );
            document.removeEventListener('keydown', handleEscape);
        };
    }, [open]);

    const toneClasses =
        tone === 'warning'
            ? 'text-amber-300/90 hover:text-amber-200'
            : tone === 'info'
                ? 'text-sky-300/90 hover:text-sky-200'
                : 'text-slate-500 hover:text-slate-300';

    return (
        <div className="relative" ref={rootRef}>
            <button
                type="button"
                onClick={() => setOpen((value) => !value)}
                className={`flex items-center gap-1 text-xs font-medium transition ${toneClasses}`}
                aria-expanded={open}
            >
                <span>{label}</span>

                <svg
                    className={`h-3.5 w-3.5 transition-transform duration-150 ${open ? 'rotate-180' : ''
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

            {open && (
                <div
                    className={`absolute bottom-full left-0 z-30 mb-2 w-72 rounded-xl border border-slate-700 bg-slate-900 p-3 shadow-xl ${panelClassName}`}
                >
                    {children}
                </div>
            )}
        </div>
    );
}