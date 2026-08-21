import { create } from 'zustand';

export const useMaistroStore = create((set, get) => ({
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
    }),

  setTempo: (tempo) => set({ tempo }),

  setEnableMetronome: (enableMetronome) =>
    set({ enableMetronome }),

  setEnableFeedback: (enableFeedback) =>
    set({ enableFeedback }),

  setSession: (session) =>
    set({
      session,
      stats: null,
    }),

  setStats: (stats) => set({ stats }),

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
      practicePaused: false,
    }),
}));