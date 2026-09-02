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

// Two staff lines' worth of vertical gap is a safe threshold for
// "this measure starts a new system row" — comfortably bigger than
// any within-row jitter between neighboring measures' note bboxes,
// but smaller than the gap between two actual systems.
const ROW_GROUPING_THRESHOLD_PX = 20;
const MEASURE_HIGHLIGHT_PADDING_PX = 6;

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

  const {
    sheet,
    practiceBusy,
    previewMeasures,
  } = useMaistroStore();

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

  function runCursorClock() {
    const clock = practiceClockRef.current;

    if (
      !clock ||
      !clock.running ||
      !practiceBusyRef.current
    ) {
      return;
    }

    const millisecondsPerBeat =
      60000 / clock.tempo;

    const elapsedBeats = Math.min(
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
      cursorAnimationFrameRef.current =
        requestAnimationFrame(runCursorClock);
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
    }

    function handleStop() {
      practiceBusyRef.current = false;

      stopCursorClock({
        hideIndicator: true,
      });
    }

    window.addEventListener(
      'maistro:practice-reset',
      handleReset,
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

      window.removeEventListener(
        'maistro:practice-reset',
        handleReset,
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
        <h2 className="text-lg font-semibold text-white">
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

          <h2 className="mb-3 text-xl font-bold text-white">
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
            className="rounded-lg bg-amber-500 px-4 py-3 font-semibold text-white hover:bg-amber-400"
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
        className="relative w-full min-w-0 min-h-[280px] flex-1 overflow-y-auto overflow-x-hidden rounded-xl border border-slate-800/50 bg-white"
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

        <div
          ref={indicatorRef}
          className="pointer-events-none absolute z-[120] hidden rounded-full bg-sky-400 shadow-[0_0_4px_rgba(56,189,248,1),0_0_10px_rgba(37,99,235,0.95),0_0_20px_rgba(37,99,235,0.8)] transition-[left,top,width] duration-75 ease-linear"
          aria-hidden="true"
        />
      </div>
    </section>
  );
}