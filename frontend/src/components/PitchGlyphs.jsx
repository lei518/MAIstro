// Shared glyph set for the feedback redesign: the state chip
// (Controls.jsx) and the score's own glyph overlay (ScoreViewer.jsx
// buildNoteGlyphOverlay) need to agree on what "sharp" and "flat"
// look like, so the cross and triangle shapes here are the exact same
// path/polygon coordinates ScoreViewer.jsx draws -- copied, not
// reinvented, specifically so the panel and the score can never show
// two different shapes for the same verdict. Check and question-mark
// have no score-overlay equivalent (a correct note gets no mark at
// all, and "not heard" is a note-ink treatment, not an overlay glyph)
// so those two are new, kept in the same minimal stroke style. The
// hollow ring (MissedGlyph) is the score's own missed-note glyph, also
// with ScoreViewer.jsx's exact coordinates; the Practice Result uses it
// (with CrossGlyph) to explain the marks left on the score.
//
// Every glyph is inline SVG (never emoji, which renders inconsistently
// across platforms and can't inherit currentColor), sized via the
// className prop, carries role="img" + aria-label, and is otherwise
// identical in API: a plain <svg> wrapper around the one shape.

function GlyphSvg({ label, className, children }) {
  return (
    <svg
      viewBox="-6 -6 12 12"
      className={className}
      role="img"
      aria-label={label}
    >
      {children}
    </svg>
  );
}

export function CrossGlyph({ className }) {
  return (
    <GlyphSvg label="wrong note" className={className}>
      <path
        d="M-4,-4 L4,4 M-4,4 L4,-4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        fill="none"
      />
    </GlyphSvg>
  );
}

export function TriangleUpGlyph({ className }) {
  return (
    <GlyphSvg label="sharp" className={className}>
      <polygon
        points="0,-4.5 4.5,4.5 -4.5,4.5"
        fill="currentColor"
      />
    </GlyphSvg>
  );
}

export function TriangleDownGlyph({ className }) {
  return (
    <GlyphSvg label="flat" className={className}>
      <polygon
        points="0,-4.5 4.5,4.5 -4.5,4.5"
        fill="currentColor"
        transform="scale(1,-1)"
      />
    </GlyphSvg>
  );
}

export function MissedGlyph({ className }) {
  return (
    <GlyphSvg label="missed note" className={className}>
      <circle
        r="3.75"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
      />
    </GlyphSvg>
  );
}

export function CheckGlyph({ className }) {
  return (
    <GlyphSvg label="in tune" className={className}>
      <path
        d="M-3.5,0.2 L-0.8,3 L4,-3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </GlyphSvg>
  );
}

export function QuestionGlyph({ className }) {
  return (
    <GlyphSvg label="not heard" className={className}>
      <path
        d="M-2.2,-2.8 Q1,-4.5 2.6,-1.5 Q3.2,0.6 0.5,1.4 Q-0.5,1.8 -0.5,3"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        fill="none"
      />
      <circle cx="-0.5" cy="4.6" r="0.75" fill="currentColor" />
    </GlyphSvg>
  );
}

// state -> glyph component, matching getPitchState's return values
// (utils/pitchDisplay.js) so a caller can go straight from state to
// the right glyph without its own switch statement.
export const PITCH_STATE_GLYPHS = {
  'in-tune': CheckGlyph,
  sharp: TriangleUpGlyph,
  flat: TriangleDownGlyph,
  wrong: CrossGlyph,
  'not-heard': QuestionGlyph,
};
