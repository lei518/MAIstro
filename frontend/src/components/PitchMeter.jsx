import { useEffect, useRef } from 'react';
import { PITCH_TOLERANCE_CENTS } from '../constants/pitchThresholds.js';
import { getPitchState, PITCH_STATE_CLASSES } from '../utils/pitchDisplay.js';

// Track spans a fixed +/-120 cents -- wider than PITCH_WRONG_NOTE_CENTS
// (100) so even a "wrong note" reading has somewhere to go before
// clamping, rather than pinning to the rail the moment it crosses into
// that tier.
const METER_RANGE_CENTS = 120;

// 50% is the centre of the track; a value of +/-METER_RANGE_CENTS maps
// to the track's own edges (0%/100%). Every position on this meter --
// the in-tune band, the tick labels, the needle -- comes from this one
// formula, never a separately-hardcoded percentage, so moving
// PITCH_TOLERANCE_CENTS or METER_RANGE_CENTS keeps everything in sync.
function centsToPercent(value) {
  return 50 + (value / METER_RANGE_CENTS) * 50;
}

const NEEDLE_MIN_PERCENT = 1.2;
const NEEDLE_MAX_PERCENT = 98.8;

const TICK_VALUES = [-100, -50, 0, 50, 100];

/**
 * Horizontal tuner: the musician reads the score with an instrument
 * in their hands and glances sideways, so direction has to be legible
 * from the needle's POSITION before any word is read. See
 * getPitchState (utils/pitchDisplay.js) for the state this colors by.
 *
 * `cents` and `confidence` are expected to come straight from
 * latestPitch (cent_diff, confidence) -- this component holds no
 * subscription of its own; Controls.jsx already re-renders on every
 * pitch_update and passes the two numbers down as props.
 *
 * aria-hidden: the cents value and the state label rendered beside
 * this meter (see Controls.jsx) are real text and already carry the
 * information: this is a redundant, position-first visual aid for a
 * sighted musician glancing sideways, not independent content.
 */
export default function PitchMeter({ cents, confidence }) {
  const needleRef = useRef(null);

  const state = getPitchState(cents, confidence);
  const notHeard = state === 'not-heard';
  const colors = PITCH_STATE_CLASSES[state];

  const bandLeft = centsToPercent(-PITCH_TOLERANCE_CENTS);
  const bandWidth =
    centsToPercent(PITCH_TOLERANCE_CENTS) - bandLeft;

  const needlePercent = notHeard
    ? 50
    : Math.min(
      NEEDLE_MAX_PERCENT,
      Math.max(
        NEEDLE_MIN_PERCENT,
        centsToPercent(cents),
      ),
    );

  // Direct imperative write on a ref, not a `left` style computed by
  // React's own render -- transform is already off the layout path
  // regardless, but this additionally skips re-running this
  // component's render output through reconciliation for the one
  // value that changes on every single pitch_update frame (~40/s).
  useEffect(() => {
    const node = needleRef.current;
    if (!node) return;
    node.style.transform = `translateX(${needlePercent}%)`;
  }, [needlePercent]);

  return (
    <div aria-hidden="true" className="w-full select-none">
      <div
        className={`relative h-6 w-full overflow-hidden rounded-full bg-slate-800 transition-opacity duration-150 ${notHeard ? 'opacity-45' : ''
          }`}
      >
        {/* In-tune band -- width/position computed from
            PITCH_TOLERANCE_CENTS, never a hardcoded percentage. */}
        <div
          className="absolute inset-y-0 bg-emerald-500/[0.17]"
          style={{
            left: `${bandLeft}%`,
            width: `${bandWidth}%`,
          }}
        />

        {/* Centre line. */}
        <div
          className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-slate-500"
          style={{ left: '50%' }}
        />

        {/* Needle -- hidden entirely while not-heard; position is
            written imperatively via the ref effect above, not via a
            React-rendered style, so it never has to wait on this
            component's own re-render. */}
        {!notHeard && (
          <div
            ref={needleRef}
            className={`absolute inset-y-0 left-0 w-1 -translate-x-1/2 rounded-full ring-[3px] ring-slate-900 transition-transform duration-75 ease-linear ${colors.fill}`}
          />
        )}
      </div>

      <div className="relative mt-1 h-3 w-full text-[10px] text-slate-500">
        {TICK_VALUES.map((value) => (
          <span
            key={value}
            className="absolute -translate-x-1/2"
            style={{ left: `${centsToPercent(value)}%` }}
          >
            {value > 0 ? `+${value}` : value}
          </span>
        ))}
      </div>
    </div>
  );
}
