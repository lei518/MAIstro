function withOpacity(variableName) {
  return ({ opacityValue }) =>
    opacityValue === undefined
      ? `rgb(var(${variableName}))`
      : `rgb(var(${variableName}) / ${opacityValue})`;
}

// Redefines the 6 Tailwind color families actually used anywhere in
// this app (see index.css's THEME + COLOR-VISION TOKENS block) to
// read from CSS custom properties switched by data-theme/
// data-color-vision on <html>, instead of Tailwind's fixed default
// hex values. Every existing className (bg-slate-900,
// text-emerald-300, border-rose-400/20, bg-indigo-500/[0.06], ...)
// keeps working completely unchanged -- opacity modifiers included,
// via Tailwind's {opacityValue} callback form -- it's only what
// those classes resolve to that now depends on the active theme.
const THEMED_FAMILIES = ['slate', 'rose', 'amber', 'emerald', 'sky', 'indigo'];

const SHADES_BY_FAMILY = {
  slate: [200, 300, 400, 500, 600, 700, 800, 900, 950],
  rose: [100, 200, 300, 400, 500, 600, 950],
  amber: [100, 200, 300, 400, 500, 600, 950],
  emerald: [100, 200, 300, 400, 500, 600, 950],
  sky: [100, 200, 300, 400, 500, 600, 950],
  indigo: [100, 200, 300, 400, 500, 600, 950],
};

const themedColors = {};
for (const family of THEMED_FAMILIES) {
  themedColors[family] = {};
  for (const shade of SHADES_BY_FAMILY[family]) {
    themedColors[family][shade] = withOpacity(`--${family}-${shade}`);
  }
}

// text-ink-strong: the theme-aware stand-in for literal text-white
// on headings/values sitting on the page or panel background. Text
// that sits on a solid colored button/badge (bg-indigo-500 etc.)
// stays literal text-white instead, since that's legible in every
// theme regardless -- see index.css's --ink-strong comment.
themedColors.ink = {
  strong: withOpacity('--ink-strong'),
};

// text-on-{family}: the verified ink for text/icons sitting directly
// ON that family's own solid -500 (or -600) fill -- a role bg-*-500
// was never actually checked for, since it was originally verified
// only as a 10% tint source (bg-rose-500/10 etc.), not as a solid
// button background. Literal text-white was used there as a guess;
// see index.css's "ON-FILL INK" block for the real numbers.
themedColors.on = {
  rose: withOpacity('--on-rose'),
  amber: withOpacity('--on-amber'),
  emerald: withOpacity('--on-emerald'),
  sky: withOpacity('--on-sky'),
  indigo: withOpacity('--on-indigo'),
};

// hover:bg-fillHover-{rose,indigo}: a dedicated hover fill for the
// two families whose on-ink is white in some theme/mode variants
// (on-rose, on-indigo -- see index.css's FILL-HOVER TOKENS block).
// Lightening the fill on hover (bg-*-400, every other family's
// pattern) moves a white ink TOWARD its own luminance and loses
// contrast instead of gaining it; amber/emerald/sky keep literal
// hover:bg-*-400 since their ink is dark in every variant, where
// lightening is always safe.
themedColors.fillHover = {
  rose: withOpacity('--fill-hover-rose'),
  indigo: withOpacity('--fill-hover-indigo'),
};

export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: themedColors,
    },
  },
  plugins: [
    // Tailwind's built-in darkMode strategy only gives a single
    // light/dark toggle, which doesn't fit this app's 3-way theme
    // (light/dark/high-contrast) -- color switching for all 3 is
    // already handled above via CSS variables, with no `dark:`
    // classes needed anywhere. The one thing variables alone can't
    // express is a few STRUCTURAL changes high-contrast needs
    // (no backdrop-blur, thicker borders/rings, stronger
    // focus-visible) -- this adds an `hc:` variant for exactly
    // those, scoped the same way the color tokens are.
    function themeVariantsPlugin({ addVariant }) {
      addVariant('hc', '[data-theme="high-contrast"] &');
      // cvs: for the one case where a className must react to
      // color-vision mode directly rather than through a CSS
      // variable -- the icon-only transport buttons that keep a
      // literal text-white in default mode (see DEFECT 6 in
      // index.css) but must switch to the verified on-fill ink
      // specifically under colorblind-safe, where text-white's
      // margin against bg-rose-500 collapses from 3.67:1 to 2.65:1.
      addVariant('cvs', '[data-color-vision="colorblind-safe"] &');
    },
  ],
};
