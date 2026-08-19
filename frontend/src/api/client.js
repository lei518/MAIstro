import axios from 'axios';

const explicitBase = import.meta.env.VITE_API_BASE;

export const API_BASE =
  explicitBase ||
  (window.location.hostname === 'localhost'
    ? 'http://localhost:8000'
    : `http://${window.location.hostname}:8000`);

export const WS_BASE = API_BASE.replace(/^http/, 'ws');

export const api = axios.create({
  baseURL: API_BASE,
  timeout: 240000,
});

export function openPracticeSocket(sessionId) {
  return new WebSocket(`${WS_BASE}/ws/practice/${sessionId}`);
}

/**
 * Upload a music sheet together with the selected instrument.
 *
 * The instrument is sent to the backend so MAIstro can determine
 * the appropriate transposition for pitch comparison.
 */
export async function uploadSheet(file, instrument = 'flute') {
  const form = new FormData();

  form.append('file', file);
  form.append('instrument', instrument);

  const { data } = await api.post('/upload-sheet', form, {
    headers: {
      'Content-Type': 'multipart/form-data',
    },
  });

  return data;
}

/**
 * List previously uploaded sheets (lightweight — no MusicXML
 * payload), for the "choose an existing file" library.
 */
export async function listSheets() {
  const { data } = await api.get('/sheets');
  return data;
}

/**
 * Load a previously uploaded sheet for practice.
 *
 * The backend splits sheet data across two endpoints (metadata,
 * and the MusicXML payload itself) — this merges both into a
 * single object shaped exactly like uploadSheet()'s response, so
 * the caller can pass it straight to the store either way.
 */
export async function loadSheet(sheetId) {
  const [{ data: metadata }, { data: xmlPayload }] =
    await Promise.all([
      api.get(`/sheet/${sheetId}`),
      api.get(`/sheet/${sheetId}/musicxml`),
    ]);

  return {
    sheet_id: metadata.sheet_id,
    filename: metadata.filename,
    notes_count: metadata.notes_count,
    duration_seconds: metadata.duration_seconds,
    difficulty_score: metadata.difficulty_score,
    difficulty_label: metadata.difficulty_label,
    estimated_grade: metadata.estimated_grade,
    omr_disclaimer_required: metadata.omr_disclaimer_required,
    difficulty_reasons: metadata.difficulty_reasons,
    difficulty_features: metadata.difficulty_features,
    musicxml: xmlPayload.musicxml,
    notes: metadata.notes,
    timestamp: metadata.uploaded_at,
  };
}

/**
 * Start a practice session.
 */
export async function startSession(payload) {
  const { data } = await api.post('/session/start', payload);
  return data;
}

/**
 * End a practice session.
 */
export async function endSession(sessionId) {
  const { data } = await api.post(`/session/${sessionId}/end`);
  return data;
}

/**
 * Get statistics for a completed practice session.
 */
export async function getStats(sessionId) {
  const { data } = await api.get(`/stats/${sessionId}`);
  return data;
}

/**
 * Get backend and pitch-engine health status.
 */
export async function getHealth() {
  const { data } = await api.get('/health');
  return data;
}