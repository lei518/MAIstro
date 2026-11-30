import { useEffect } from 'react';

/**
 * In-app confirmation dialog. Renders nothing when `open` is
 * false. Escape and clicking the backdrop both cancel.
 */
export default function ConfirmDialog({
    open,
    title,
    message,
    confirmLabel = 'Remove',
    cancelLabel = 'Cancel',
    tone = 'danger',
    onConfirm,
    onCancel,
}) {
    useEffect(() => {
        if (!open) return undefined;

        function handleKeyDown(event) {
            if (event.key === 'Escape') onCancel();
        }

        document.addEventListener('keydown', handleKeyDown);

        return () => {
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [open, onCancel]);

    if (!open) return null;

    const confirmClasses =
        tone === 'danger'
            ? 'maistro-solid-btn bg-rose-500 text-on-rose hover:bg-fillHover-rose'
            : 'maistro-solid-btn bg-indigo-500 text-on-indigo hover:bg-fillHover-indigo';

    return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <div
                className="absolute inset-0 bg-black/60 backdrop-blur-sm"
                onClick={onCancel}
                aria-hidden="true"
            />

            <div
                className="relative w-full max-w-sm rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"
                role="alertdialog"
                aria-modal="true"
                aria-label={title}
            >
                {title && (
                    <h3 className="mb-2 text-base font-semibold text-ink-strong">
                        {title}
                    </h3>
                )}

                <p className="mb-5 text-sm leading-relaxed text-slate-300">
                    {message}
                </p>

                <div className="flex justify-end gap-2">
                    <button
                        type="button"
                        onClick={onCancel}
                        className="rounded-lg bg-slate-800 px-3.5 py-2 text-sm font-medium text-slate-300 transition hover:bg-slate-700 hover:text-ink-strong"
                    >
                        {cancelLabel}
                    </button>

                    <button
                        type="button"
                        onClick={onConfirm}
                        className={`rounded-lg px-3.5 py-2 text-sm font-semibold transition ${confirmClasses}`}
                    >
                        {confirmLabel}
                    </button>
                </div>
            </div>
        </div>
    );
}