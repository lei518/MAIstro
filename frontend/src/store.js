import { create } from 'zustand';

export const useMaistroStore = create((set, get) => ({
  health: null,
  sheet: null,
  session: null,
  stats: null,
  wsStatus: 'disconnected',

  // Selected instrument — canonical id string ('flute',
  // 'clarinet_bb', 'alto_sax_eb'). See src/constants/instruments.js.
  instrument: 'flute',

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