// SCORE CURSOR VERSION: REPEAT_AWARE_V2
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import { useMaistroStore } from '../store.js';
import { buildScoreTimeline } from '../utils/scoreTimeline.js';
import {
  clearPlaybackPosition,
  setPlaybackPosition,
} from '../utils/playbackPosition.js';
import { getAudioClockTime } from '../utils/audioClock.js';
import {
  markElementMapNotReady,
  markElementMapReady,
} from '../utils/elementMapReadiness.js';

// Two staff lines' worth of vertical gap is a safe threshold for
// "this measure starts a new system row" — comfortably bigger than
// any within-row jitter between neighboring measures' note bboxes,
// but smaller than the gap between two actual systems.
const ROW_GROUPING_THRESHOLD_PX = 20;
const MEASURE_HIGHLIGHT_PADDING_PX = 6;

// Verdict painting, feedback-states rework: a note's verdict is now
// one of 'wrong' | 'out_of_tune_high' | 'out_of_tune_low' |
// 'uncertain' | undefined (correct/unmarked), written as a single
// data-verdict attribute on the note's <g> element instead of
// multiple classList.toggle calls -- see index.css for the
// fill/stroke rules keyed off it (Tailwind rose/amber palette,
// matching the old classes' look for 'wrong'/'out_of_tune_*';
// 'uncertain' adds no new color at all, geometry only). One attribute
// write replaces what used to be two classList.toggle calls per
// element, and that's true per GLYPH element too (see below) -- going
// from 2 verdict values to 4 made MORE classList churn the obvious
// risk, so this collapses to the single-attribute form proactively
// rather than waiting to measure a regression in, per the latency
// report.
const VERDICT_ATTR = 'verdict';

// Shape glyphs (× for a wrong note, a triangle for out-of-tune, a hollow
// ring for a missed note -- the ring is painted after the session only and
// shown in every color-vision mode, see makeRingShape. The triangle points
// up for sharp/high, down for flat/low via a CSS transform
// on the SAME polygon, so there is still only one shape element per
// direction, not two) — colorblind-safe mode's primary distinguishing
// signal for this pair, not a nice-to-have: a CVD simulation check
// found rose-500/amber-500 (and their -600 stroke shades) only
// ~13-17° apart in hue in the colorblind-safe palette, and measured
// as low as ΔE 8-13 in CIELAB under full deuteranopia — below the
// ~15 margin the info/accent pair cleared comfortably. See the
// visibility rule in index.css: the × and triangle render only under
// [data-color-vision="colorblind-safe"], driven by the SAME
// data-verdict attribute (set unconditionally regardless of mode, so
// there's no mode-check anywhere on the verdict-painting hot path --
// only the CSS decides whether it's ever actually painted).
const GLYPH_CLASS = 'maistro-glyph';
const GLYPH_OFFSET_ABOVE_NOTE_PX = 13;

// ------------------------------------------------------------------
// Wrong-note paint latency instrumentation (verification only)
//
// decidedAtMs on the maistro:note-verdict event is the true
// end-to-end capture timestamp: stamped in pitchCaptureWorklet.js
// when the audio was actually captured, carried on the outgoing
// binary audio_frame, echoed back unchanged by the backend as
// pitch_update.captured_at_ms (see main.py), and read back out in
// Controls.jsx's recordNoteVerdictFrame. The delta between that and
// the moment this component actually flips the CSS class (see
// flushPendingVerdictPaints) is the full capture-to-paint number the
// real-time marking feature is judged on — not just backend
// round-trip time. Samples are kept in two buckets (first bar vs.
// the rest of the piece, per Controls.jsx's isNoteInFirstBar) since
// the two are expected to behave differently — see Part B of the
// latency work. Call window.maistroReportVerdictLatency() from the
// console during/after a practice session for median/p95 of each.
// ------------------------------------------------------------------

const VERDICT_LATENCY_SAMPLE_CAP = 500;
let verdictLatencySamplesMs = [];
let firstBarVerdictLatencySamplesMs = [];

function recordVerdictLatencySample(sampleMs, isFirstBar) {
  if (!Number.isFinite(sampleMs)) return;

  const bucket = isFirstBar
    ? firstBarVerdictLatencySamplesMs
    : verdictLatencySamplesMs;

  bucket.push(sampleMs);

  if (bucket.length > VERDICT_LATENCY_SAMPLE_CAP) {
    bucket.shift();
  }
}

function summarizeLatencyBucket(samples) {
  if (samples.length === 0) return null;

  const sorted = [...samples].sort((a, b) => a - b);

  const median =
    sorted[Math.floor(sorted.length / 2)];

  // Nearest-rank method: the smallest sample at or beyond the 95th
  // percentile position.
  const p95Index = Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * 0.95) - 1,
  );

  const p95 = sorted[p95Index];

  return { median, p95, count: sorted.length };
}

if (typeof window !== 'undefined') {
  window.maistroReportVerdictLatency = () => {
    const rest = summarizeLatencyBucket(
      verdictLatencySamplesMs,
    );

    const firstBar = summarizeLatencyBucket(
      firstBarVerdictLatencySamplesMs,
    );

    if (!rest && !firstBar) {
      console.info(
        '[MAIstro] No verdict-paint latency samples yet — play a wrong note during a live session first.',
      );

      return null;
    }

    if (firstBar) {
      console.info(
        `[MAIstro] First-bar capture-to-paint latency — median ${firstBar.median.toFixed(1)}ms, p95 ${firstBar.p95.toFixed(1)}ms, n=${firstBar.count} (target: <150ms)`,
      );
    } else {
      console.info(
        '[MAIstro] No first-bar samples yet.',
      );
    }

    if (rest) {
      console.info(
        `[MAIstro] Steady-state capture-to-paint latency — median ${rest.median.toFixed(1)}ms, p95 ${rest.p95.toFixed(1)}ms, n=${rest.count} (target: <100ms)`,
      );
    } else {
      console.info(
        '[MAIstro] No steady-state (post-first-bar) samples yet.',
      );
    }

    return { firstBar, rest };
  };
}

/**
 * Every SVG element belonging to a rendered measure's notes, found
 * by walking OSMD's graphical model (GraphicalMusicSheet.MeasureList
 * -> GraphicalMeasure.staffEntries -> graphicalVoiceEntries -> notes
 * -> VexFlowGraphicalNote.getSVGGElement()). This is the same "get
 * pixel geometry straight from the rendered SVG" approach
 * getGraphicalNoteRect already uses for the practice cursor, just
 * scoped to a whole measure instead of "notes under cursor."
 */
function getMeasureSvgElements(osmd, sourceMeasureIndex) {
  const graphicalMeasures =
    osmd?.GraphicSheet?.MeasureList?.[sourceMeasureIndex] || [];

  const elements = [];

  graphicalMeasures.forEach((graphicalMeasure) => {
    graphicalMeasure?.staffEntries?.forEach((staffEntry) => {
      staffEntry?.graphicalVoiceEntries?.forEach(
        (voiceEntry) => {
          voiceEntry?.notes?.forEach((note) => {
            const element = note?.getSVGGElement?.();

            if (element?.isConnected) {
              elements.push(element);
            }
          });
        },
      );
    });
  });

  return elements;
}

function boundingRectFromElements(elements) {
  const rectangles = elements
    .map((element) => element.getBoundingClientRect())
    .filter(
      (rectangle) =>
        Number.isFinite(rectangle.left) &&
        Number.isFinite(rectangle.top) &&
        rectangle.width >= 0 &&
        rectangle.height >= 0,
    );

  if (rectangles.length === 0) return null;

  return {
    left: Math.min(...rectangles.map((r) => r.left)),
    right: Math.max(...rectangles.map((r) => r.right)),
    top: Math.min(...rectangles.map((r) => r.top)),
    bottom: Math.max(...rectangles.map((r) => r.bottom)),
  };
}

const CURSOR_OPTIONS = {
  /*
   * OSMD's native cursor provides exact note geometry and iterator
   * timing. It is hidden visually; MAIstro draws the neon dash.
   */
  type: 0,
  color: '#2563eb',
  alpha: 0.001,
  follow: false,
};

function getCursorElement(osmd, container) {
  const directCursor = osmd?.cursor?.cursorElement;

  if (directCursor?.isConnected) {
    return directCursor;
  }

  if (!container) return null;

  return (
    container.querySelector('.osmd-cursor') ||
    container.querySelector('[id^="cursorImg"]') ||
    container.querySelector('[id*="cursor"]') ||
    container.querySelector('[class*="cursor"]')
  );
}

function hideNativeCursor(osmd, container) {
  const cursorElement = getCursorElement(osmd, container);

  if (!cursorElement) return;

  cursorElement.style.setProperty(
    'opacity',
    '0',
    'important',
  );

  cursorElement.style.setProperty(
    'background',
    'transparent',
    'important',
  );

  cursorElement.style.setProperty(
    'border',
    '0',
    'important',
  );

  cursorElement.style.setProperty(
    'box-shadow',
    'none',
    'important',
  );

  cursorElement.style.pointerEvents = 'none';
  cursorElement.style.zIndex = '80';
}

function getGraphicalNoteRect(osmd) {
  try {
    const graphicalNotes =
      osmd?.cursor?.GNotesUnderCursor?.() || [];

    const rectangles = graphicalNotes
      .map((graphicalNote) =>
        graphicalNote?.getSVGGElement?.(),
      )
      .filter((element) => element?.isConnected)
      .map((element) => element.getBoundingClientRect())
      .filter(
        (rectangle) =>
          Number.isFinite(rectangle.left) &&
          Number.isFinite(rectangle.top) &&
          rectangle.width >= 0 &&
          rectangle.height >= 0,
      );

    if (rectangles.length === 0) {
      return null;
    }

    return {
      left: Math.min(
        ...rectangles.map((rectangle) => rectangle.left),
      ),
      right: Math.max(
        ...rectangles.map((rectangle) => rectangle.right),
      ),
      top: Math.min(
        ...rectangles.map((rectangle) => rectangle.top),
      ),
      bottom: Math.max(
        ...rectangles.map((rectangle) => rectangle.bottom),
      ),
      width:
        Math.max(
          ...rectangles.map((rectangle) => rectangle.right),
        ) -
        Math.min(
          ...rectangles.map((rectangle) => rectangle.left),
        ),
      height:
        Math.max(
          ...rectangles.map((rectangle) => rectangle.bottom),
        ) -
        Math.min(
          ...rectangles.map((rectangle) => rectangle.top),
        ),
    };
  } catch {
    return null;
  }
}

/**
 * Builds the highlight boxes for the Targeted Practice preview:
 * dim everything except the given measure numbers, with a focus
 * ring around each. Coordinates are relative to scrollBox's own
 * scrollable content (same trick syncNeonIndicator uses for the
 * cursor dash), so the overlay stays correctly positioned as the
 * musician scrolls.
 *
 * Vertical extent for each highlighted measure comes from its whole
 * system row (every measure whose note geometry falls within
 * ROW_GROUPING_THRESHOLD_PX of the same top), not just that
 * measure's own notes — a rest-only measure has little or no note
 * geometry of its own, so borrowing its row neighbors' height keeps
 * the highlight box full-staff-height instead of a sliver.
 */
function computeMeasureHighlights(
  osmd,
  scoreTimeline,
  scrollBox,
  wantedMeasureNumbers,
) {
  if (
    !osmd?.GraphicSheet ||
    !scrollBox ||
    !wantedMeasureNumbers ||
    wantedMeasureNumbers.length === 0
  ) {
    return null;
  }

  const sourceMeasures =
    scoreTimeline?.sourceMeasures || [];

  if (sourceMeasures.length === 0) return null;

  const rectsByIndex = sourceMeasures.map((measure) =>
    boundingRectFromElements(
      getMeasureSvgElements(osmd, measure.index),
    ),
  );

  const rows = [];

  rectsByIndex.forEach((rect, index) => {
    if (!rect) return;

    let row = rows.find(
      (candidate) =>
        Math.abs(candidate.top - rect.top) <
        ROW_GROUPING_THRESHOLD_PX,
    );

    if (!row) {
      row = {
        top: rect.top,
        bottom: rect.bottom,
        indices: [],
      };

      rows.push(row);
    }

    row.top = Math.min(row.top, rect.top);
    row.bottom = Math.max(row.bottom, rect.bottom);
    row.indices.push(index);
  });

  const wanted = new Set(
    wantedMeasureNumbers.map(Number),
  );

  const scrollRect = scrollBox.getBoundingClientRect();

  const holes = [];

  sourceMeasures.forEach((measure, index) => {
    if (!wanted.has(Number(measure.number))) return;

    const rect = rectsByIndex[index];

    if (!rect) return;

    const row = rows.find((candidate) =>
      candidate.indices.includes(index),
    );

    const top = row ? row.top : rect.top;
    const bottom = row ? row.bottom : rect.bottom;

    holes.push({
      left:
        rect.left -
        scrollRect.left +
        scrollBox.scrollLeft -
        MEASURE_HIGHLIGHT_PADDING_PX,
      top:
        top -
        scrollRect.top +
        scrollBox.scrollTop -
        MEASURE_HIGHLIGHT_PADDING_PX,
      width:
        rect.right -
        rect.left +
        MEASURE_HIGHLIGHT_PADDING_PX * 2,
      height:
        bottom -
        top +
        MEASURE_HIGHLIGHT_PADDING_PX * 2,
    });
  });

  if (holes.length === 0) return null;

  return {
    width: scrollBox.scrollWidth,
    height: scrollBox.scrollHeight,
    holes,
  };
}

function getIteratorProperty(iterator, names) {
  for (const name of names) {
    if (iterator?.[name] !== undefined) {
      return iterator[name];
    }
  }

  return undefined;
}

function iteratorReachedEnd(iterator) {
  return Boolean(
    getIteratorProperty(iterator, [
      'EndReached',
      'endReached',
    ]),
  );
}

function moveIteratorNext(iterator) {
  const move =
    iterator?.moveToNext ||
    iterator?.MoveToNext;

  if (typeof move !== 'function') {
    return false;
  }

  move.call(iterator);
  return true;
}

function getIteratorTimestampRealValue(iterator) {
  const timestamp = getIteratorProperty(iterator, [
    'currentTimeStamp',
    'CurrentTimeStamp',
  ]);

  const realValue = getIteratorProperty(timestamp, [
    'realValue',
    'RealValue',
  ]);

  const numericValue = Number(realValue);

  return Number.isFinite(numericValue)
    ? numericValue
    : null;
}

function buildOsmdCursorTimeline(osmd, beatType) {
  const sourceIterator =
    osmd?.cursor?.Iterator ||
    osmd?.cursor?.iterator;

  const iterator = sourceIterator?.clone?.();

  if (!iterator) {
    return [0];
  }

  const positions = [];
  const maximumSteps = 100000;
  let steps = 0;

  while (
    !iteratorReachedEnd(iterator) &&
    steps < maximumSteps
  ) {
    const timestampRealValue =
      getIteratorTimestampRealValue(iterator);

    if (timestampRealValue !== null) {
      /*
       * OSMD timestamps use whole-note fractions:
       * 0.25 is one quarter note.
       *
       * Multiplying by beatType converts the timestamp into the
       * denominator beat used by the metronome. For 4/4:
       * quarter = 1 beat, half = 2 beats, whole = 4 beats.
       */
      const onsetBeat =
        timestampRealValue * beatType;

      const previous =
        positions[positions.length - 1];

      if (
        previous === undefined ||
        Math.abs(onsetBeat - previous) > 0.000001
      ) {
        positions.push(onsetBeat);
      }
    }

    if (!moveIteratorNext(iterator)) {
      break;
    }

    steps += 1;
  }

  return positions.length > 0 ? positions : [0];
}

function buildPlaybackCursorTimeline(
  sourceCursorBeats,
  scoreTimeline,
) {
  const playbackSteps = [];
  const playbackMeasures =
    scoreTimeline?.measures || [];

  playbackMeasures.forEach(
    (measureOccurrence) => {
      const sourceStart =
        measureOccurrence.sourceStartBeat;

      const sourceEnd =
        measureOccurrence.sourceEndBeat;

      sourceCursorBeats.forEach(
        (sourceBeat, sourceCursorIndex) => {
          const belongsToMeasure =
            sourceBeat >=
            sourceStart - 0.000001 &&
            sourceBeat <
            sourceEnd - 0.000001;

          if (!belongsToMeasure) {
            return;
          }

          playbackSteps.push({
            playbackBeat:
              measureOccurrence.startBeat +
              (sourceBeat - sourceStart),
            sourceBeat,
            sourceCursorIndex,
            sourceMeasureIndex:
              measureOccurrence.sourceIndex,
            repeatPass:
              measureOccurrence.repeatPass || 1,
          });
        },
      );
    },
  );

  playbackSteps.sort(
    (a, b) =>
      a.playbackBeat - b.playbackBeat,
  );

  return playbackSteps.length > 0
    ? playbackSteps
    : [
      {
        playbackBeat: 0,
        sourceBeat: 0,
        sourceCursorIndex: 0,
        sourceMeasureIndex: 0,
        repeatPass: 1,
      },
    ];
}

function findCursorIndexAtBeat(
  cursorBeatTimeline,
  elapsedBeats,
) {
  let low = 0;
  let high = cursorBeatTimeline.length - 1;
  let result = 0;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);

    const middleValue =
      typeof cursorBeatTimeline[middle] ===
        'number'
        ? cursorBeatTimeline[middle]
        : cursorBeatTimeline[middle]
          ?.playbackBeat ?? 0;

    if (
      middleValue <=
      elapsedBeats + 0.000001
    ) {
      result = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return result;
}

export default function ScoreViewer() {
  const containerRef = useRef(null);
  const scrollRef = useRef(null);
  const indicatorRef = useRef(null);

  const osmdRef = useRef(null);
  const cursorIndexRef = useRef(0);
  const cursorBeatTimelineRef = useRef([0]);
  const playbackCursorTimelineRef =
    useRef([
      {
        playbackBeat: 0,
        sourceCursorIndex: 0,
      },
    ]);
  const renderIdRef = useRef(0);
  const cursorRefreshTimerRef = useRef(null);
  const cursorAnimationFrameRef = useRef(null);
  const practiceClockRef = useRef(null);
  const practiceBusyRef = useRef(false);

  // note_index -> that note's rendered <g> SVG element(s). Rebuilt
  // after every OSMD render (initial render and resize — see
  // buildNoteIndexElementMap) since a fresh render invalidates every
  // previous element reference.
  const noteIndexElementMapRef = useRef({});

  // note_index -> { wrong, outOfTune } glyph <g> elements in the
  // overlay below (see glyphOverlayRef / buildNoteGlyphOverlay).
  // Rebuilt at the exact same points as noteIndexElementMapRef,
  // since it's derived from the same note geometry.
  const glyphElementMapRef = useRef({});

  // Imperatively-managed <svg> overlay holding every note's glyph
  // pair — not React-rendered content, so rebuilding it never
  // re-renders this component (same reasoning as noteIndexElementMapRef).
  const glyphOverlayRef = useRef(null);

  // Verdicts queued by the maistro:note-verdict window event,
  // flushed in a single requestAnimationFrame callback — see
  // queueVerdictPaint. Several verdicts landing in the same frame
  // (rare, but possible right after a resize/re-render repaint)
  // produce one paint pass instead of one per event.
  const pendingVerdictPaintsRef = useRef(new Map());
  const verdictPaintFrameRef = useRef(null);

  // Individual selectors, not a whole-store destructure: this
  // component owns the OSMD instance and must NOT re-render at
  // pitch_update frame rate (~40/sec). latestPitch, mistakes, and
  // noteVerdicts all change that fast (or, for noteVerdicts, on
  // every real-time wrong-note mark) — none of them are subscribed
  // to here. Wrong-note painting instead happens imperatively via
  // the maistro:note-verdict event (see the window listener below),
  // fully outside React's render cycle; noteVerdicts is still read,
  // but only non-reactively via useMaistroStore.getState(), at the
  // handful of moments a full repaint is needed (initial render,
  // resize, session reset).
  const sheet = useMaistroStore((state) => state.sheet);
  const practiceBusy = useMaistroStore(
    (state) => state.practiceBusy,
  );
  const previewMeasures = useMaistroStore(
    (state) => state.previewMeasures,
  );

  const scoreTimeline = useMemo(
    () => buildScoreTimeline(sheet?.musicxml),
    [sheet?.musicxml],
  );

  const [renderState, setRenderState] =
    useState('idle');

  const [renderError, setRenderError] =
    useState('');

  const [
    disclaimerAccepted,
    setDisclaimerAccepted,
  ] = useState(false);

  // Targeted Practice preview highlight (dim + focus ring around
  // the measure(s) currently selected in PracticeResultModal).
  const [measureHighlight, setMeasureHighlight] =
    useState(null);

  const measureHighlightTimerRef = useRef(null);
  const highlightMaskId = useId();

  const needsDisclaimer =
    sheet?.omr_disclaimer_required ||
    sheet?.difficulty_label === 'Intermediate' ||
    sheet?.difficulty_label === 'Advanced';

  useEffect(() => {
    setDisclaimerAccepted(false);
    setRenderState('idle');
    setRenderError('');

    cursorIndexRef.current = 0;
    cursorBeatTimelineRef.current = [0];
    playbackCursorTimelineRef.current = [
      {
        playbackBeat: 0,
        sourceCursorIndex: 0,
      },
    ];
    practiceClockRef.current = null;
    setMeasureHighlight(null);
    noteIndexElementMapRef.current = {};
    glyphElementMapRef.current = {};

    if (glyphOverlayRef.current) {
      while (glyphOverlayRef.current.firstChild) {
        glyphOverlayRef.current.removeChild(
          glyphOverlayRef.current.firstChild,
        );
      }
    }

    clearPlaybackPosition();
    markElementMapNotReady();

    if (verdictPaintFrameRef.current !== null) {
      cancelAnimationFrame(verdictPaintFrameRef.current);
      verdictPaintFrameRef.current = null;
    }

    pendingVerdictPaintsRef.current.clear();
  }, [sheet?.sheet_id]);

  // Recompute the highlight whenever the previewed selection
  // changes (picker interactions in PracticeResultModal).
  useEffect(() => {
    refreshMeasureHighlights();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewMeasures, scoreTimeline]);

  function cancelCursorAnimation() {
    if (cursorAnimationFrameRef.current !== null) {
      cancelAnimationFrame(
        cursorAnimationFrameRef.current,
      );

      cursorAnimationFrameRef.current = null;
    }
  }

  function syncNeonIndicator() {
    const indicator = indicatorRef.current;

    if (!practiceBusyRef.current) {
      if (indicator) {
        indicator.style.display = 'none';
      }

      return;
    }

    const scrollBox = scrollRef.current;
    const container = containerRef.current;
    const osmd = osmdRef.current;

    if (
      !scrollBox ||
      !container ||
      !indicator ||
      !osmd?.cursor
    ) {
      return;
    }

    hideNativeCursor(osmd, container);

    const noteRect =
      getGraphicalNoteRect(osmd) ||
      getCursorElement(
        osmd,
        container,
      )?.getBoundingClientRect();

    if (!noteRect) {
      indicator.style.display = 'none';
      return;
    }

    const scrollRect =
      scrollBox.getBoundingClientRect();

    const noteCenterX =
      noteRect.left -
      scrollRect.left +
      scrollBox.scrollLeft +
      noteRect.width / 2;

    const noteBottom =
      noteRect.bottom -
      scrollRect.top +
      scrollBox.scrollTop;

    const dashWidth = Math.max(
      28,
      Math.min(48, noteRect.width + 16),
    );

    const left = noteCenterX - dashWidth / 2;

    /*
     * The note SVG bounding box includes the notehead, stem, flag,
     * and beam. Ten pixels below its bottom keeps the dash outside
     * the notation instead of crossing the staff or notehead.
     */
    const top = noteBottom + 10;

    Object.assign(indicator.style, {
      display: 'block',
      left: `${Math.max(0, left)}px`,
      top: `${Math.max(0, top)}px`,
      width: `${dashWidth}px`,
      height: '5px',
    });
  }

  function keepIndicatorVisible() {
    const scrollBox = scrollRef.current;
    const indicator = indicatorRef.current;

    if (
      !scrollBox ||
      !indicator ||
      indicator.style.display === 'none'
    ) {
      return;
    }

    const indicatorRect =
      indicator.getBoundingClientRect();

    const scrollRect =
      scrollBox.getBoundingClientRect();

    const isAbove =
      indicatorRect.top < scrollRect.top + 100;

    const isBelow =
      indicatorRect.bottom > scrollRect.bottom - 100;

    if (!isAbove && !isBelow) return;

    const indicatorTopInsideBox =
      indicatorRect.top -
      scrollRect.top +
      scrollBox.scrollTop;

    scrollBox.scrollTo({
      top: Math.max(
        0,
        indicatorTopInsideBox -
        scrollBox.clientHeight / 2,
      ),
      behavior: 'smooth',
    });
  }

  function refreshCursorVisual(delay = 0) {
    if (cursorRefreshTimerRef.current) {
      window.clearTimeout(
        cursorRefreshTimerRef.current,
      );
    }

    cursorRefreshTimerRef.current =
      window.setTimeout(() => {
        const osmd = osmdRef.current;
        const container = containerRef.current;

        if (!osmd?.cursor || !container) {
          return;
        }

        hideNativeCursor(osmd, container);
        syncNeonIndicator();
        keepIndicatorVisible();
      }, delay);
  }

  function refreshMeasureHighlights(delay = 0) {
    if (measureHighlightTimerRef.current) {
      window.clearTimeout(
        measureHighlightTimerRef.current,
      );
    }

    measureHighlightTimerRef.current =
      window.setTimeout(() => {
        const osmd = osmdRef.current;
        const scrollBox = scrollRef.current;

        setMeasureHighlight(
          computeMeasureHighlights(
            osmd,
            scoreTimeline,
            scrollBox,
            previewMeasures,
          ),
        );
      }, delay);
  }

  function resetCursor() {
    const osmd = osmdRef.current;
    const container = containerRef.current;

    if (!osmd?.cursor || !container) {
      return;
    }

    cursorIndexRef.current = 0;

    try {
      osmd.cursor.reset();
      osmd.cursor.show();
      osmd.cursor.update();

      hideNativeCursor(osmd, container);
      syncNeonIndicator();
      refreshCursorVisual(40);
    } catch {
      // Invalid MusicXML can prevent cursor initialization.
    }
  }

  function moveCursorToIndex(targetIndex) {
    const osmd = osmdRef.current;
    const container = containerRef.current;

    if (!osmd?.cursor || !container) {
      return;
    }

    const safeTarget = Math.max(
      0,
      Math.min(
        targetIndex,
        cursorBeatTimelineRef.current.length - 1,
      ),
    );

    try {
      if (safeTarget < cursorIndexRef.current) {
        osmd.cursor.reset();
        cursorIndexRef.current = 0;
      }

      while (
        cursorIndexRef.current < safeTarget
      ) {
        osmd.cursor.next();
        cursorIndexRef.current += 1;
      }

      osmd.cursor.show();
      osmd.cursor.update();

      hideNativeCursor(osmd, container);
      syncNeonIndicator();
      refreshCursorVisual(30);
    } catch {
      // Cursor has reached the end of the rendered score.
    }
  }

  /**
   * Maps backend note_index -> the note's rendered <g> SVG
   * element(s), by walking the live cursor through every distinct
   * position already computed in cursorBeatTimeline (see
   * buildOsmdCursorTimeline) — the same traversal the practice
   * cursor itself uses, not a second one written from scratch.
   *
   * The backend's note_index numbers the flat sheet.notes list built
   * during OMR: one entry per note-or-rest, in chronological order.
   * For the monophonic, single-staff sheets MAIstro targets, that
   * lines up exactly with the cursor's own "i-th distinct position"
   * order, so no separate remapping table is needed — step N here is
   * note_index N. A future multi-voice or chord sheet would need to
   * revisit this assumption.
   *
   * This temporarily moves the live cursor to measure geometry, so
   * it restores the cursor to wherever it actually was (e.g.
   * mid-session) via the same moveCursorToIndex used everywhere else
   * — this is a measurement pass, not a visible cursor jump.
   */
  function buildNoteIndexElementMap(osmd, cursorBeatTimeline) {
    const map = {};

    if (!osmd?.cursor) return map;

    const stepCount = cursorBeatTimeline?.length || 0;

    if (stepCount === 0) return map;

    const restoreIndex = cursorIndexRef.current;

    try {
      osmd.cursor.reset();

      for (
        let step = 0;
        step < stepCount;
        step += 1
      ) {
        const graphicalNotes =
          osmd.cursor.GNotesUnderCursor?.() || [];

        const elements = graphicalNotes
          .map((graphicalNote) =>
            graphicalNote?.getSVGGElement?.(),
          )
          .filter((element) => element?.isConnected);

        if (elements.length > 0) {
          map[step] = elements;
        }

        if (step < stepCount - 1) {
          osmd.cursor.next();
        }
      }

      cursorIndexRef.current = stepCount - 1;
    } catch {
      // Best-effort — leave whatever was collected before the error.
    }

    moveCursorToIndex(restoreIndex);

    // Diagnostic for the index-space-mismatch hypothesis: if the
    // cursor's own step count doesn't match the backend's total note
    // count for this sheet, note_index values the backend echoes
    // back (which count over its own notes_json) can land on cursor
    // steps this map never populated — the lookup in
    // flushPendingVerdictPaints then silently finds nothing and the
    // note never turns red. Logged once per (re)build, not per
    // frame, so it's always on rather than needing a debug flag.
    const backendNoteCount = Array.isArray(sheet?.notes)
      ? sheet.notes.length
      : null;

    if (
      backendNoteCount !== null &&
      backendNoteCount !== stepCount
    ) {
      console.warn(
        `[MAIstro] Cursor step count (${stepCount}) does not match the backend's note count (${backendNoteCount}) for this sheet — ` +
        'note_index values from the backend may not resolve to an SVG element, silently dropping some wrong-note marks.',
      );
    }

    return map;
  }

  /**
   * Builds the colorblind-safe shape-glyph overlay: for every note in
   * noteIndexElementMap, ONE <g class="maistro-glyph"> positioned
   * centered above that note's bounding box (same scrollBox-relative
   * coordinate conversion computeMeasureHighlights uses), containing
   * both shape children (× and triangle) so a single data-verdict
   * attribute on the group -- set in applyNoteVerdicts /
   * flushPendingVerdictPaints -- picks which one CSS shows, and
   * whether the triangle points up or down (see index.css). Rebuilt
   * at the same points as noteIndexElementMapRef (initial render,
   * resize, stale-map refresh) since note positions come from the
   * same geometry pass.
   *
   * Visibility/shape/direction all come from that one attribute write
   * — this function only ever runs at render/resize time, never per
   * frame, so none of the getBoundingClientRect calls here land
   * anywhere near the verdict-painting hot path.
   */
  function buildNoteGlyphOverlay(noteIndexElementMap, scrollBox) {
    const svg = glyphOverlayRef.current;

    glyphElementMapRef.current = {};

    if (!svg || !scrollBox) return;

    while (svg.firstChild) {
      svg.removeChild(svg.firstChild);
    }

    const scrollRect = scrollBox.getBoundingClientRect();

    svg.setAttribute('width', String(scrollBox.scrollWidth));
    svg.setAttribute('height', String(scrollBox.scrollHeight));

    function makeCrossShape() {
      const path = document.createElementNS(
        'http://www.w3.org/2000/svg',
        'path',
      );

      path.setAttribute('class', 'glyph-x');

      path.setAttribute(
        'd',
        'M-4,-4 L4,4 M-4,4 L4,-4',
      );

      path.setAttribute('stroke-width', '2.25');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('fill', 'none');

      return path;
    }

    // Symmetric around its own origin (unlike the original -5/+4
    // points) so the CSS scaleY(-1) flip used for the flat/low
    // direction produces an exact mirror image, not a 1px-off one.
    function makeTriangleShape() {
      const polygon = document.createElementNS(
        'http://www.w3.org/2000/svg',
        'polygon',
      );

      polygon.setAttribute('class', 'glyph-triangle');

      polygon.setAttribute(
        'points',
        '0,-4.5 4.5,4.5 -4.5,4.5',
      );

      return polygon;
    }

    // Hollow ring for a MISSED note (nothing heard while it was due) --
    // painted only after the session ends. Unlike the × and triangle it is
    // shown in every color-vision mode (see index.css): its grey ink is close
    // to the 'uncertain' grey, so the shape has to carry the difference.
    function makeRingShape() {
      const circle = document.createElementNS(
        'http://www.w3.org/2000/svg',
        'circle',
      );

      circle.setAttribute('class', 'glyph-ring');
      circle.setAttribute('r', '3.75');
      circle.setAttribute('stroke-width', '1.75');
      circle.setAttribute('fill', 'none');

      return circle;
    }

    Object.entries(noteIndexElementMap).forEach(
      ([noteIndex, elements]) => {
        const rect = boundingRectFromElements(elements);

        if (!rect) return;

        const centerX =
          rect.left -
          scrollRect.left +
          scrollBox.scrollLeft +
          (rect.right - rect.left) / 2;

        const topY =
          rect.top -
          scrollRect.top +
          scrollBox.scrollTop -
          GLYPH_OFFSET_ABOVE_NOTE_PX;

        const glyph = document.createElementNS(
          'http://www.w3.org/2000/svg',
          'g',
        );

        glyph.setAttribute('class', GLYPH_CLASS);
        glyph.appendChild(makeCrossShape());
        glyph.appendChild(makeTriangleShape());
        glyph.appendChild(makeRingShape());

        glyph.setAttribute(
          'transform',
          `translate(${centerX}, ${topY})`,
        );

        svg.appendChild(glyph);

        glyphElementMapRef.current[noteIndex] = glyph;
      },
    );
  }

  /**
   * Bulk repaint: (re)applies every verdict currently in the store
   * against whatever's currently in noteIndexElementMapRef. Used only
   * for the handful of moments a FULL repaint is needed — right after
   * rebuilding the element map (initial render, resize — a fresh OSMD
   * render invalidates every previously painted element) and when
   * clearing marks for a new session/sheet (see handleReset and the
   * sheet-change effect). Not on the real-time per-frame path — a
   * single newly-decided verdict is painted directly by
   * flushPendingVerdictPaints instead, without touching every other
   * note or going through React.
   */
  function applyNoteVerdicts(verdicts) {
    const map = noteIndexElementMapRef.current;

    Object.entries(map).forEach(
      ([noteIndex, elements]) => {
        const verdict = verdicts?.[noteIndex];

        elements.forEach((element) => {
          if (verdict) {
            element.dataset[VERDICT_ATTR] = verdict;
          } else {
            delete element.dataset[VERDICT_ATTR];
          }
        });

        const glyph = glyphElementMapRef.current[noteIndex];

        if (glyph) {
          if (verdict) {
            glyph.dataset[VERDICT_ATTR] = verdict;
          } else {
            delete glyph.dataset[VERDICT_ATTR];
          }
        }
      },
    );
  }

  /**
   * Real-time path for a single note's wrong verdict (see
   * Controls.jsx recordNoteVerdictFrame, which dispatches
   * maistro:note-verdict the instant a note crosses the
   * consecutive-wrong-frame threshold). Deliberately bypasses React
   * entirely: no state/props, no re-render, just an O(1) lookup in
   * the already-cached noteIndexElementMapRef and a direct classList
   * write. Multiple verdicts queued within the same animation frame
   * are flushed together in flushPendingVerdictPaints, so N verdicts
   * landing at once cost one paint, not N. This callback never reads
   * layout (no getBoundingClientRect etc.) — only getGraphicalNoteRect
   * (the practice cursor's geometry) does that, in its own separate
   * rAF loop — so this path can never be the cause of a
   * write-then-forced-reflow stall.
   */
  function queueVerdictPaint(
    noteIndex,
    verdict,
    decidedAtMs,
    isFirstBar,
  ) {
    pendingVerdictPaintsRef.current.set(String(noteIndex), {
      verdict,
      decidedAtMs,
      isFirstBar,
    });

    if (verdictPaintFrameRef.current !== null) return;

    verdictPaintFrameRef.current = requestAnimationFrame(
      flushPendingVerdictPaints,
    );
  }

  /**
   * OSMD's autoResize re-renders the whole score ~200 ms after ANY window
   * resize (including the synthetic resize event fired above after this
   * component's own render()), and it does that without telling us. Every
   * note <g> element is replaced, so the cached note-index -> element map
   * silently points at DETACHED elements: toggling a class on them
   * changes nothing on screen and logs nothing, so wrong-note marks never
   * appear. If the cache is stale, rebuild it from the live SVG and
   * repaint every verdict that is already in the store.
   * Returns true when it had to rebuild.
   */
  function refreshElementMapIfStale() {
    const osmd = osmdRef.current;

    if (!osmd) return false;

    const sample = Object.values(
      noteIndexElementMapRef.current,
    )[0]?.[0];

    if (!sample || sample.isConnected) return false;

    noteIndexElementMapRef.current =
      buildNoteIndexElementMap(
        osmd,
        cursorBeatTimelineRef.current,
      );

    buildNoteGlyphOverlay(
      noteIndexElementMapRef.current,
      scrollRef.current,
    );

    applyNoteVerdicts(
      useMaistroStore.getState().noteVerdicts,
    );

    return true;
  }

  function flushPendingVerdictPaints() {
    verdictPaintFrameRef.current = null;

    const pending = pendingVerdictPaintsRef.current;
    pendingVerdictPaintsRef.current = new Map();

    // The verdict that triggered this paint may have been decided after OSMD
    // silently re-rendered; make sure the map points at live elements first.
    refreshElementMapIfStale();

    const paintedAtMs = performance.now();

    pending.forEach(({ verdict, decidedAtMs, isFirstBar }, noteIndex) => {
      const elements =
        noteIndexElementMapRef.current[noteIndex];

      if (!elements) {
        // This is the failure mode Hypothesis 3 describes: a verdict
        // was decided (the backend resolved a note_index and this
        // component queued a paint for it) but nothing in the cached
        // map answers to that index, so the mark is silently
        // dropped — the note stays black with no error. Always
        // logged, not gated behind a debug flag, since it should
        // never happen and is cheap when it doesn't.
        console.warn(
          `[MAIstro] Wrong-note mark for note_index=${noteIndex} has no matching SVG element — mark dropped silently. ` +
          `Element map currently has ${Object.keys(noteIndexElementMapRef.current).length} entries.`,
        );

        return;
      }

      elements.forEach((element) => {
        if (verdict) {
          element.dataset[VERDICT_ATTR] = verdict;
        } else {
          delete element.dataset[VERDICT_ATTR];
        }
      });

      // Same O(1) attribute write as above, on the pre-built glyph
      // group for this note — no geometry work here, see
      // buildNoteGlyphOverlay. Whether this is ever actually visible
      // depends only on the data-color-vision attribute via CSS;
      // writing it unconditionally costs nothing when it isn't shown.
      const glyph = glyphElementMapRef.current[noteIndex];

      if (glyph) {
        if (verdict) {
          glyph.dataset[VERDICT_ATTR] = verdict;
        } else {
          delete glyph.dataset[VERDICT_ATTR];
        }
      }

      if (typeof decidedAtMs === 'number') {
        recordVerdictLatencySample(
          paintedAtMs - decidedAtMs,
          isFirstBar,
        );
      }
    });
  }

  function runCursorClock() {
    const clock = practiceClockRef.current;

    if (
      !clock ||
      !clock.running ||
      !practiceBusyRef.current
    ) {
      return;
    }

    const secondsPerBeat = 60 / clock.tempo;
    const millisecondsPerBeat = secondsPerBeat * 1000;

    // Prefer the same AudioContext clock the metronome/reference
    // tones are actually scheduled against (see audioClock.js) over
    // performance.now(). Both clocks start in sync, but they're not
    // the same physical clock and drift apart at a small, nonzero,
    // machine-dependent rate — a rAF loop keyed to performance.now()
    // will gradually pull ahead of or fall behind what the musician
    // actually hears, and the error compounds over the piece. Only
    // fall back to performance.now() if no AudioContext exists yet
    // (shouldn't happen once a session's running — ensureClickContext
    // is always awaited first — but this keeps the clock from
    // breaking rather than silently misbehaving if it ever does).
    const audioClockNow = getAudioClockTime();

    const elapsedBeats =
      audioClockNow !== null &&
        typeof clock.startAudioTime === 'number'
        ? Math.min(
          clock.totalBeats,
          Math.max(
            0,
            (audioClockNow - clock.startAudioTime) /
            secondsPerBeat,
          ),
        )
        : Math.min(
          clock.totalBeats,
          Math.max(
            0,
            (performance.now() -
              clock.startPerformanceMs) /
            millisecondsPerBeat,
          ),
        );

    const playbackStepIndex =
      findCursorIndexAtBeat(
        playbackCursorTimelineRef.current,
        elapsedBeats,
      );

    const targetSourceCursorIndex =
      playbackCursorTimelineRef.current[
        playbackStepIndex
      ]?.sourceCursorIndex ?? 0;

    if (
      targetSourceCursorIndex !==
      cursorIndexRef.current
    ) {
      moveCursorToIndex(
        targetSourceCursorIndex,
      );
    }

    if (elapsedBeats < clock.totalBeats) {
      // Published every frame so Controls.jsx can tag each outgoing
      // microphone frame with exactly the note the cursor is showing
      // right now — see playbackPosition.js. targetSourceCursorIndex
      // is already repeat-aware and Targeted-Practice-aware (it's
      // the very value moveCursorToIndex above uses), so this can't
      // diverge from what's on screen the way a second,
      // independently-computed backend timeline could.
      setPlaybackPosition({
        noteIndex: targetSourceCursorIndex,
        elapsedBeats,
        updatedAtMs: performance.now(),
      });

      cursorAnimationFrameRef.current =
        requestAnimationFrame(runCursorClock);
    } else {
      // Past the final note — deliberately cleared rather than left
      // pointing at the last note. Freezing on the last index here
      // would reproduce, on the frontend, the exact end-of-piece bug
      // being fixed on the backend (expected_note_at_elapsed holding
      // the last note indefinitely): any mic frames captured after
      // the piece ends but before "End Practice" is clicked would
      // otherwise keep getting scored against a note that isn't
      // sounding anymore.
      clearPlaybackPosition();
    }
  }

  function handlePracticeStart(event) {
    cancelCursorAnimation();

    practiceBusyRef.current = true;

    practiceClockRef.current = {
      running: true,
      startPerformanceMs:
        Number(
          event?.detail?.startPerformanceMs,
        ) || performance.now(),
      // See runCursorClock — this is the primary clock reference;
      // startPerformanceMs above only backs it up if no AudioContext
      // is available.
      startAudioTime:
        typeof event?.detail?.startAudioTime === 'number'
          ? event.detail.startAudioTime
          : null,
      totalBeats:
        Number(event?.detail?.totalBeats) ||
        scoreTimeline.totalBeats,
      tempo:
        Number(event?.detail?.tempo) || 120,
    };

    // A Targeted Practice session carries its own stitched timeline
    // (segments jumped together with no gap — see Controls.jsx
    // buildTargetedTimeline). Rebuilding the playback cursor
    // timeline against it means the cursor jumps straight from one
    // selected measure to the next, skipping everything in between,
    // exactly like the metronome/audio already do. A normal session
    // or reference playback omits it, so this just rebuilds against
    // the same full-piece scoreTimeline it was already using.
    const activeTimeline =
      event?.detail?.timeline || scoreTimeline;

    if (osmdRef.current) {
      playbackCursorTimelineRef.current =
        buildPlaybackCursorTimeline(
          cursorBeatTimelineRef.current,
          activeTimeline,
        );
    }

    resetCursor();

    cursorAnimationFrameRef.current =
      requestAnimationFrame(runCursorClock);
  }

  function stopCursorClock({ hideIndicator = true } = {}) {
    cancelCursorAnimation();

    if (practiceClockRef.current) {
      practiceClockRef.current.running = false;
    }

    if (hideIndicator && indicatorRef.current) {
      indicatorRef.current.style.display = 'none';
    }
  }

  function pauseCursorClock() {
    cancelCursorAnimation();

    const clock = practiceClockRef.current;

    if (!clock) return;

    clock.running = false;
    clock.pausedAtPerformanceMs = performance.now();

    // Deliberately do not hide the indicator here — a paused cursor
    // should stay visible exactly where it stopped, unlike a full
    // stop which clears it.
  }

  function resumeCursorClock() {
    const clock = practiceClockRef.current;

    if (!clock) return;

    const pausedAt =
      clock.pausedAtPerformanceMs ?? performance.now();

    const pausedDurationMs = performance.now() - pausedAt;

    // Shift the clock's reference start time forward by however
    // long we were paused, so runCursorClock's elapsed-beats math
    // continues from the same position rather than jumping ahead.
    clock.startPerformanceMs += pausedDurationMs;
    delete clock.pausedAtPerformanceMs;

    clock.running = true;

    cancelCursorAnimation();

    cursorAnimationFrameRef.current =
      requestAnimationFrame(runCursorClock);
  }

  useEffect(() => {
    if (
      !sheet?.musicxml ||
      !containerRef.current
    ) {
      return undefined;
    }

    if (
      needsDisclaimer &&
      !disclaimerAccepted
    ) {
      return undefined;
    }

    const container = containerRef.current;
    const renderId = renderIdRef.current + 1;

    renderIdRef.current = renderId;

    let cancelled = false;
    let osmd = null;
    let domObserver = null;
    let domRepaintTimer = null;

    /*
     * React.StrictMode runs effects twice in development.
     * A dedicated host and cleanup prevent duplicate scores.
     */
    const renderHost =
      document.createElement('div');

    renderHost.className = 'relative w-full';
    renderHost.style.width = '100%';

    container.replaceChildren(renderHost);

    osmdRef.current = null;
    cursorIndexRef.current = 0;
    cursorBeatTimelineRef.current = [0];
    playbackCursorTimelineRef.current = [
      {
        playbackBeat: 0,
        sourceCursorIndex: 0,
      },
    ];

    setRenderState('loading');
    setRenderError('');

    async function renderScore() {
      try {
        osmd = new OpenSheetMusicDisplay(
          renderHost,
          {
            autoResize: true,
            backend: 'svg',
            drawTitle: true,
            drawComposer: false,
            disableCursor: false,
            followCursor: false,
            cursorsOptions: [
              CURSOR_OPTIONS,
            ],
          },
        );

        osmd.zoom = 1.0;

        await osmd.load(sheet.musicxml);

        if (
          cancelled ||
          renderId !== renderIdRef.current ||
          !renderHost.isConnected
        ) {
          return;
        }

        await osmd.render();

        if (
          cancelled ||
          renderId !== renderIdRef.current ||
          !renderHost.isConnected
        ) {
          return;
        }

        osmdRef.current = osmd;

        if (osmd.cursor) {
          osmd.cursor.SkipInvisibleNotes = true;
          osmd.cursor.reset();
          osmd.cursor.show();
          osmd.cursor.update();

          cursorBeatTimelineRef.current =
            buildOsmdCursorTimeline(
              osmd,
              scoreTimeline.beatType,
            );

          playbackCursorTimelineRef.current =
            buildPlaybackCursorTimeline(
              cursorBeatTimelineRef.current,
              scoreTimeline,
            );

          hideNativeCursor(osmd, container);

          noteIndexElementMapRef.current =
            buildNoteIndexElementMap(
              osmd,
              cursorBeatTimelineRef.current,
            );

          buildNoteGlyphOverlay(
            noteIndexElementMapRef.current,
            scrollRef.current,
          );

          applyNoteVerdicts(
            useMaistroStore.getState().noteVerdicts,
          );

          markElementMapReady();

          // OSMD re-renders itself on window resize (see
          // refreshElementMapIfStale). Watch for its SVG being replaced and
          // rebuild the note map + repaint the marks once it settles.
          domObserver = new MutationObserver(() => {
            window.clearTimeout(domRepaintTimer);

            domRepaintTimer = window.setTimeout(() => {
              refreshElementMapIfStale();
            }, 120);
          });

          domObserver.observe(renderHost, {
            childList: true,
            subtree: true,
          });
        }

        setRenderState('ready');

        refreshCursorVisual(80);
        refreshMeasureHighlights(80);

        if (
          practiceBusyRef.current &&
          practiceClockRef.current?.running
        ) {
          cancelCursorAnimation();

          cursorAnimationFrameRef.current =
            requestAnimationFrame(runCursorClock);
        }
      } catch (error) {
        if (
          cancelled ||
          renderId !== renderIdRef.current
        ) {
          return;
        }

        setRenderError(
          error.message || String(error),
        );

        setRenderState('error');
      }
    }

    renderScore();

    return () => {
      cancelled = true;

      cancelCursorAnimation();

      domObserver?.disconnect();
      window.clearTimeout(domRepaintTimer);

      if (cursorRefreshTimerRef.current) {
        window.clearTimeout(
          cursorRefreshTimerRef.current,
        );

        cursorRefreshTimerRef.current = null;
      }

      if (measureHighlightTimerRef.current) {
        window.clearTimeout(
          measureHighlightTimerRef.current,
        );

        measureHighlightTimerRef.current = null;
      }

      if (osmdRef.current === osmd) {
        osmdRef.current = null;
      }

      if (indicatorRef.current) {
        indicatorRef.current.style.display = 'none';
      }

      try {
        osmd?.cursor?.Dispose?.();
      } catch {
        // Cursor may already be removed.
      }

      try {
        osmd?.clear?.();
      } catch {
        // OSMD backend may already be cleared.
      }

      if (container.contains(renderHost)) {
        renderHost.remove();
      }
    };
  }, [
    sheet?.musicxml,
    needsDisclaimer,
    disclaimerAccepted,
    scoreTimeline.beatType,
  ]);

  // OSMD's own `autoResize` option only re-lays-out the score when
  // the browser WINDOW itself resizes — it has no way to notice
  // this container merely getting narrower/wider because a sibling
  // element (like the sidebar) pushed it around via CSS. That's why
  // the notation would shrink when the sidebar opened but never
  // grow back when it closed: nothing ever told OSMD the container
  // had changed size again. A ResizeObserver watches the actual
  // element instead, so it reacts correctly to any width change
  // regardless of what caused it.
  useEffect(() => {
    const scrollBox = scrollRef.current;

    if (!scrollBox) return undefined;

    let lastWidth = scrollBox.clientWidth;
    let debounceTimer = null;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];

      if (!entry) return;

      const nextWidth = entry.contentRect.width;

      // Ignore pure height changes (e.g. content growing taller) —
      // only a real width change means OSMD needs to re-lay-out.
      if (Math.abs(nextWidth - lastWidth) < 1) return;

      lastWidth = nextWidth;

      if (debounceTimer) {
        window.clearTimeout(debounceTimer);
      }

      // Debounced so the many intermediate resize events fired
      // during the sidebar's CSS width transition don't each
      // trigger their own re-render — only the final settled
      // width does.
      debounceTimer = window.setTimeout(() => {
        const osmd = osmdRef.current;

        if (!osmd) return;

        osmd.render();

        // Also nudge OSMD's own autoResize handler (registered
        // because of the autoResize:true option) via a synthetic
        // window resize event — belt-and-suspenders in case it
        // does additional internal bookkeeping beyond a plain
        // render() call that we'd otherwise miss.
        window.dispatchEvent(new Event('resize'));

        // A fresh render regenerates the note DOM elements, which
        // shifts where the practice cursor indicator needs to
        // point — re-sync it so it doesn't end up pointing at a
        // stale position. The same reflow shifts measure geometry
        // too, so the Targeted Practice highlight needs the same
        // re-sync.
        refreshCursorVisual(50);
        refreshMeasureHighlights(50);

        // The re-render also invalidated every note <g> element the
        // wrong-note map was pointing to, and any color already
        // applied to them is gone along with the old elements —
        // rebuild the map against the new SVG and repaint from the
        // store immediately, so marks survive the resize.
        noteIndexElementMapRef.current =
          buildNoteIndexElementMap(
            osmd,
            cursorBeatTimelineRef.current,
          );

        buildNoteGlyphOverlay(
          noteIndexElementMapRef.current,
          scrollBox,
        );

        applyNoteVerdicts(
          useMaistroStore.getState().noteVerdicts,
        );

        markElementMapReady();
      }, 200);
    });

    observer.observe(scrollBox);

    return () => {
      if (debounceTimer) {
        window.clearTimeout(debounceTimer);
      }

      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    practiceBusyRef.current = practiceBusy;

    if (!practiceBusy) {
      stopCursorClock({
        hideIndicator: true,
      });
    }
  }, [practiceBusy]);

  useEffect(() => {
    function handleReset() {
      resetCursor();

      if (!practiceBusyRef.current) {
        if (indicatorRef.current) {
          indicatorRef.current.style.display = 'none';
        }
      }

      // Fires on every new session start (onStartWithCountIn calls
      // resetPractice() — which zeroes the store's noteVerdicts —
      // before dispatching this event), so the store is already
      // empty by the time this runs. A full repaint against that
      // empty map is what actually clears last session's red marks
      // off the score.
      pendingVerdictPaintsRef.current.clear();

      applyNoteVerdicts(
        useMaistroStore.getState().noteVerdicts,
      );

      // The new session's cursor clock hasn't published its first
      // position yet at this point (handlePracticeStart hasn't run
      // for it), so any leftover value from the session that just
      // ended must not linger and get attached to an early mic frame.
      clearPlaybackPosition();
    }

    function handleComplete() {
      stopCursorClock({
        hideIndicator: false,
      });

      const finalPlaybackStep =
        playbackCursorTimelineRef.current[
        playbackCursorTimelineRef.current
          .length - 1
        ];

      moveCursorToIndex(
        finalPlaybackStep
          ?.sourceCursorIndex ?? 0,
      );

      // Belt-and-suspenders alongside runCursorClock's own
      // end-of-piece clear: this timer and that rAF loop are
      // scheduled independently (setTimeout vs requestAnimationFrame)
      // and can settle a frame or two apart.
      clearPlaybackPosition();
    }

    function handleStop() {
      practiceBusyRef.current = false;

      stopCursorClock({
        hideIndicator: true,
      });

      // Practice ended mid-piece (before naturally reaching the end,
      // where runCursorClock would have cleared it already) — cancel
      // any leftover position so it can't attach to a stray mic frame
      // that arrives in the brief window before the socket closes.
      clearPlaybackPosition();
    }

    function handleNoteVerdict(event) {
      const { noteIndex, verdict, decidedAtMs, isFirstBar } =
        event?.detail || {};

      if (noteIndex == null) return;

      queueVerdictPaint(
        noteIndex,
        verdict,
        decidedAtMs,
        isFirstBar,
      );
    }

    window.addEventListener(
      'maistro:practice-reset',
      handleReset,
    );

    window.addEventListener(
      'maistro:note-verdict',
      handleNoteVerdict,
    );

    window.addEventListener(
      'maistro:practice-start',
      handlePracticeStart,
    );

    window.addEventListener(
      'maistro:practice-pause',
      pauseCursorClock,
    );

    window.addEventListener(
      'maistro:practice-resume',
      resumeCursorClock,
    );

    window.addEventListener(
      'maistro:score-complete',
      handleComplete,
    );

    window.addEventListener(
      'maistro:practice-stop',
      handleStop,
    );

    return () => {
      cancelCursorAnimation();

      if (verdictPaintFrameRef.current !== null) {
        cancelAnimationFrame(verdictPaintFrameRef.current);
        verdictPaintFrameRef.current = null;
      }

      pendingVerdictPaintsRef.current.clear();

      window.removeEventListener(
        'maistro:practice-reset',
        handleReset,
      );

      window.removeEventListener(
        'maistro:note-verdict',
        handleNoteVerdict,
      );

      window.removeEventListener(
        'maistro:practice-start',
        handlePracticeStart,
      );

      window.removeEventListener(
        'maistro:practice-pause',
        pauseCursorClock,
      );

      window.removeEventListener(
        'maistro:practice-resume',
        resumeCursorClock,
      );

      window.removeEventListener(
        'maistro:score-complete',
        handleComplete,
      );

      window.removeEventListener(
        'maistro:practice-stop',
        handleStop,
      );
    };
  }, [scoreTimeline.totalBeats]);

  if (!sheet) {
    return (
      <section className="rounded-2xl border border-slate-800/70 bg-slate-900/40 p-6">
        <h2 className="text-lg font-semibold text-ink-strong">
          Score Viewer
        </h2>

        <p className="mt-2 text-sm text-slate-500">
          Upload a beginner sheet image to render the score here.
        </p>
      </section>
    );
  }

  if (
    needsDisclaimer &&
    !disclaimerAccepted
  ) {
    return (
      <section className="rounded-2xl border border-slate-800/70 bg-slate-900/40 p-4">
        <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-6">
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-amber-300">
            OMR Accuracy Disclaimer
          </p>

          <h2 className="mb-3 text-xl font-bold text-ink-strong">
            This sheet was classified as{' '}
            {sheet.difficulty_label}.
          </h2>

          <p className="mb-4 text-sm leading-6 text-amber-100/80">
            MAIstro is optimized for beginner, single-staff music
            sheets. Since this uploaded sheet was classified as{' '}
            {sheet.difficulty_label}, Audiveris may render some
            notes, rhythms, articulations, or measures less
            accurately. Please review the rendered sheet before
            starting practice.
          </p>

          {sheet.difficulty_reasons?.length > 0 && (
            <div className="mb-4 rounded-xl bg-slate-950/40 p-4">
              <p className="mb-2 text-sm font-semibold text-amber-200">
                Why this was classified as{' '}
                {sheet.difficulty_label}:
              </p>

              <ul className="list-disc space-y-1 pl-5 text-sm text-amber-100/70">
                {sheet.difficulty_reasons.map(
                  (reason, index) => (
                    <li key={`${reason}-${index}`}>
                      {reason}
                    </li>
                  ),
                )}
              </ul>
            </div>
          )}

          <button
            type="button"
            onClick={() =>
              setDisclaimerAccepted(true)
            }
            className="maistro-solid-btn rounded-lg bg-amber-500 px-4 py-3 font-semibold text-on-amber hover:bg-amber-400"
          >
            I understand, render the sheet
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col rounded-2xl border border-slate-800/70 bg-slate-900/40 p-3">
      <div className="mb-1.5 flex shrink-0 items-center justify-between">
        <h2 className="text-sm font-semibold text-slate-400">
          Score
        </h2>
      </div>

      {renderState === 'loading' && (
        <div className="mb-3 shrink-0 rounded-xl border border-slate-800/70 bg-slate-950/40 p-4 text-sm text-slate-400">
          Rendering score…
        </div>
      )}

      {renderState === 'error' && (
        <div className="mb-3 shrink-0 rounded-xl border border-rose-400/20 bg-rose-500/10 p-4 text-sm text-rose-200">
          Score rendering failed: {renderError}
        </div>
      )}

      <div
        ref={scrollRef}
        // isolate: keeps the overlays' z-60..z-120 (and the OSMD
        // cursor's) inside the score, so popovers outside it paint
        // above them.
        className="relative isolate w-full min-w-0 min-h-[280px] flex-1 overflow-y-auto overflow-x-hidden rounded-xl border border-slate-800/50 bg-white"
      >
        <div
          ref={containerRef}
          className="mx-auto min-h-[650px] w-full max-w-[1250px] p-6"
        />

        {measureHighlight && (
          <svg
            className="pointer-events-none absolute left-0 top-0 z-[60]"
            width={measureHighlight.width}
            height={measureHighlight.height}
            aria-hidden="true"
          >
            <defs>
              <mask id={highlightMaskId}>
                <rect
                  x="0"
                  y="0"
                  width={measureHighlight.width}
                  height={measureHighlight.height}
                  fill="white"
                />

                {measureHighlight.holes.map(
                  (hole, index) => (
                    <rect
                      key={index}
                      x={hole.left}
                      y={hole.top}
                      width={hole.width}
                      height={hole.height}
                      rx="6"
                      fill="black"
                    />
                  ),
                )}
              </mask>
            </defs>

            <rect
              x="0"
              y="0"
              width={measureHighlight.width}
              height={measureHighlight.height}
              fill="rgba(2, 6, 23, 0.68)"
              mask={`url(#${highlightMaskId})`}
            />

            {measureHighlight.holes.map((hole, index) => (
              <rect
                key={index}
                x={hole.left}
                y={hole.top}
                width={hole.width}
                height={hole.height}
                rx="6"
                fill="none"
                stroke="#818cf8"
                strokeWidth="2.5"
              />
            ))}
          </svg>
        )}

        {/* Shape glyphs (× for wrong, a triangle for out-of-tune --
            pointing up for sharp/high, down for flat/low -- in
            colorblind-safe mode; a hollow ring for missed, in every
            mode) — see buildNoteGlyphOverlay. Content is managed
            entirely imperatively (never React-rendered), same as
            noteIndexElementMapRef; this element only exists as a
            container. Rendering, shape and direction are all gated
            purely by CSS (see index.css) on data-color-vision and
            each glyph group's own data-verdict attribute, so nothing
            here needs to know which color-vision mode or verdict is
            active. */}
        <svg
          ref={glyphOverlayRef}
          className="pointer-events-none absolute left-0 top-0 z-[115]"
          aria-hidden="true"
        />

        <div
          ref={indicatorRef}
          className="pointer-events-none absolute z-[120] hidden rounded-full bg-sky-400 shadow-[0_0_4px_rgba(56,189,248,1),0_0_10px_rgba(37,99,235,0.95),0_0_20px_rgba(37,99,235,0.8)] transition-[left,top,width] duration-75 ease-linear"
          aria-hidden="true"
        />
      </div>
    </section>
  );
}