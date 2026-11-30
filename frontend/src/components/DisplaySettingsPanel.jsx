import { useMaistroStore } from '../store.js';

const THEME_OPTIONS = [
  {
    id: 'dark',
    label: 'Dark',
    hint: 'Default — matches the original look',
  },
  {
    id: 'light',
    label: 'Light',
  },
  {
    id: 'high-contrast',
    label: 'High Contrast',
    hint: 'Max legibility — no blur, heavier borders',
  },
];

const COLOR_VISION_OPTIONS = [
  {
    id: 'default',
    label: 'Default',
  },
  {
    id: 'colorblind-safe',
    label: 'Colorblind-safe',
    hint: 'Okabe-Ito palette + shape markers on the score',
  },
];

function OptionRow({ selected, label, hint, onSelect }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`w-full rounded-lg px-3.5 py-2.5 text-left text-sm font-medium transition ${
        selected
          ? 'bg-indigo-500 text-on-indigo ring-1 ring-inset ring-indigo-300'
          : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700 active:bg-slate-600'
      }`}
    >
      {label}

      {hint && (
        <span
          className={`mt-0.5 block text-xs font-normal ${
            // text-on-indigo, full opacity -- not /80: on-indigo's
            // margin over the real indigo-500 fill is already thin
            // in two combos (dark default 4.52:1, dark
            // colorblind-safe 4.55:1), and any opacity below 100%
            // drops both under AA (re-checked independently, since
            // the on-ink table above was only verified at full
            // opacity). The dimmed-hint look is sacrificed here for
            // AA; see PracticeResultModal.jsx's matching hint for
            // the same fix.
            selected ? 'text-on-indigo' : 'text-slate-500'
          }`}
        >
          {hint}
        </span>
      )}
    </button>
  );
}

/**
 * Theme (light/dark/high-contrast) and color-vision mode
 * (default/colorblind-safe) controls — see index.css's THEME +
 * COLOR-VISION TOKENS block and store.js's setTheme/
 * setColorVisionMode for what these actually switch. Docked in
 * Sidebar.jsx alongside Practice History / Uploaded Files, following
 * the same utility-panel pattern.
 */
export default function DisplaySettingsPanel() {
  const { theme, colorVisionMode, setTheme, setColorVisionMode } =
    useMaistroStore();

  // No self-padding — this is bare content, used both inside
  // Popover.jsx's own panel (which already pads itself) and docked
  // in Sidebar.jsx (which pads it like PracticeHistory.jsx does).
  return (
    <div className="flex flex-col gap-5">
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
          Theme
        </h3>

        <div className="flex flex-col gap-1.5">
          {THEME_OPTIONS.map((option) => (
            <OptionRow
              key={option.id}
              label={option.label}
              hint={option.hint}
              selected={theme === option.id}
              onSelect={() => setTheme(option.id)}
            />
          ))}
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
          Color Vision
        </h3>

        <div className="flex flex-col gap-1.5">
          {COLOR_VISION_OPTIONS.map((option) => (
            <OptionRow
              key={option.id}
              label={option.label}
              hint={option.hint}
              selected={colorVisionMode === option.id}
              onSelect={() => setColorVisionMode(option.id)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
