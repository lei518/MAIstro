import { create } from 'zustand';
import {
  applyColorVisionMode,
  applyTheme,
  getStoredColorVisionMode,
  getStoredTheme,
} from './utils/themePreferences.js';
import {
  getStoredAutoFinish,
  storeAutoFinish,
} from './utils/sessionPreferences.js';

export const useMaistroStore = create((set, get) => ({
  // Theme ('light' | 'dark' | 'high-contrast') and color-vision mode
  // ('default' | 'colorblind-safe') -- see index.css's THEME +
  // COLOR-VISION TOKENS block for what these actually control.
  // Initialized from localStorage (via themePreferences.js) so a
  // saved preference survives reloads; index.html's own inline
  // script already applied the data-theme/data-color-vision
  // attributes before this module even loads, so setTheme/
  // setColorVisionMode below only need to handle in-session changes.
  theme: getStoredTheme(),
  colorVisionMode: getStoredColorVisionMode(),

  health: null,
  sheet: null,
  // Informational notice shown briefly after loading a sheet —
  // e.g. "already in your library" on a duplicate upload, or "now
  // also available under Clarinet" after selecting an existing
  // sheet with a different instrument active. Settable from
  // wherever a sheet gets loaded (Sidebar library, the Upload
  // screen's Your Files tab, or a fresh upload).
  sheetNotice: null,
  session: null,
  stats: null,
  // True while the automatic Practice Result modal (accuracy +
  // most-incorrect-measures + Targeted Practice picker) is shown,
  // set whenever a completed session's stats come back from
  // POST /session/{id}/end + GET /stats/{id}.
  resultModalOpen: false,

  // Measure numbers (from the MusicXML, matching scoreTimeline's
  // sourceMeasures[].number) the musician is currently previewing
  // in the Targeted Practice picker — e.g. the recommended set, a
  // manual pick as it's toggled, or a range as it's typed. Null
  // means no live preview, so ScoreViewer shows the whole score
  // undimmed.
  previewMeasures: null,

  // Per-note wrong/correct verdicts, keyed by the backend's
  // note_index (see pitch_update messages). Decided from majority
  // vote across many frames — see Controls.jsx recordNoteVerdictFrame
  // — and rendered as red noteheads directly on the score (see
  // ScoreViewer.jsx applyNoteVerdicts). Persists after a session
  // ends so the musician can review it alongside the Practice
  // Result; cleared on a new session or a new sheet.
  noteVerdicts: {},

  wsStatus: 'disconnected',

  // Selected instrument — canonical id string ('flute',
  // 'clarinet_bb', 'alto_sax_eb'), or null if nothing's been
  // chosen yet. Picking a sheet from a library folder sets this to
  // match that folder; uploading a new sheet asks explicitly.
  // See src/constants/instruments.js.
  instrument: null,

  tempo: 120,
  enableMetronome: true,
  enableFeedback: true,
  // Finish the session by itself once the piece has ended and the
  // musician has gone quiet (see hooks/useAutoFinish.js). Persisted.
  autoFinish: getStoredAutoFinish(),

  latestPitch: null,
  mistakes: [],
  currentNoteIndex: null,
  error: '',

  // Reference playback (listen to the uploaded sheet). Independent
  // of a practice session; see the playback module in Controls.jsx.
  // isPaused is only meaningful while isPlaying is true.
  isPlaying: false,
  isPaused: false,

  uploadBusy: false,
  practiceBusy: false,

  // True only while an active practice session (practiceBusy) is
  // temporarily paused. Distinct from reference-playback's isPaused.
  practicePaused: false,

  audioSource: import.meta.env.VITE_AUDIO_SOURCE || 'browser',

  setTheme: (theme) => {
    applyTheme(theme);
    set({ theme });
  },

  setColorVisionMode: (colorVisionMode) => {
    applyColorVisionMode(colorVisionMode);
    set({ colorVisionMode });
  },

  setHealth: (health) => set({ health }),

  setInstrument: (instrument) => set({ instrument }),

  setSheetNotice: (sheetNotice) => set({ sheetNotice }),

  setSheet: (sheet) =>
    set({
      sheet,
      mistakes: [],
      latestPitch: null,
      currentNoteIndex: null,
      stats: null,
      resultModalOpen: false,
      previewMeasures: null,
      noteVerdicts: {},
    }),

  setTempo: (tempo) => set({ tempo }),

  setEnableMetronome: (enableMetronome) =>
    set({ enableMetronome }),

  setEnableFeedback: (enableFeedback) =>
    set({ enableFeedback }),

  setAutoFinish: (autoFinish) => {
    storeAutoFinish(autoFinish);
    set({ autoFinish });
  },

  setSession: (session) =>
    set({
      session,
      stats: null,
      resultModalOpen: false,
      previewMeasures: null,
    }),

  setStats: (stats) =>
    set({
      stats,
      resultModalOpen: Boolean(stats),
    }),

  closeResultModal: () =>
    set({
      resultModalOpen: false,
      previewMeasures: null,
    }),

  setPreviewMeasures: (previewMeasures) =>
    set({ previewMeasures }),

  setNoteVerdict: (noteIndex, verdict) =>
    set((state) => ({
      noteVerdicts: {
        ...state.noteVerdicts,
        [noteIndex]: verdict,
      },
    })),

  setWsStatus: (wsStatus) => set({ wsStatus }),

  setError: (error) => set({ error }),

  setUploadBusy: (uploadBusy) =>
    set({ uploadBusy }),

  setPracticeBusy: (practiceBusy) =>
    set({ practiceBusy }),

  setPracticePaused: (practicePaused) =>
    set({ practicePaused }),

  setIsPlaying: (isPlaying) => set({ isPlaying }),

  setIsPaused: (isPaused) => set({ isPaused }),

  setLatestPitch: (latestPitch) =>
    set({
      latestPitch,
      currentNoteIndex:
        latestPitch?.note_index ?? get().currentNoteIndex,
    }),

  addMistake: (mistake) =>
    set((state) => ({
      mistakes: [mistake, ...state.mistakes].slice(0, 50),
      currentNoteIndex:
        mistake.note_index ?? state.currentNoteIndex,
    })),

  resetPractice: () =>
    set({
      latestPitch: null,
      mistakes: [],
      currentNoteIndex: null,
      stats: null,
      resultModalOpen: false,
      previewMeasures: null,
      noteVerdicts: {},
      practicePaused: false,
    }),
}));