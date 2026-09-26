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
 * Un-files a sheet from one instrument's library folder. Doesn't
 * touch the sheet's content or any practice history — only removes
 * it from that specific instrument's folder. If it was the sheet's
 * last folder, it simply stops appearing in the library.
 */
export async function removeSheetInstrument(sheetId, instrument) {
  const { data } = await api.delete(
    `/sheet/${sheetId}/instrument/${instrument}`,
  );
  return data;
}

/**
 * Load a previously uploaded sheet for practice.
 *
 * The backend splits sheet data across two endpoints (metadata,
 * and the MusicXML payload itself) — this merges both into a
 * single object shaped exactly like uploadSheet()'s response, so
 * the caller can pass it straight to the store either way.
 *
 * Pass `instrument` when the sheet is being selected for practice
 * with a specific instrument (as opposed to just inspecting it) —
 * this registers that (sheet, instrument) pairing on the backend,
 * so the sheet shows up in that instrument's library folder too,
 * even if it was originally uploaded under a different one.
 *
 * Registration is deliberately best-effort and kept OUT of the
 * critical path: it runs after the sheet itself has already loaded
 * successfully, in its own try/catch. If it fails for any reason —
 * including an older backend that doesn't have this route yet —
 * the sheet still loads normally instead of the whole selection
 * silently breaking.
 */
export async function loadSheet(sheetId, instrument) {
  const [{ data: metadata }, { data: xmlPayload }] =
    await Promise.all([
      api.get(`/sheet/${sheetId}`),
      api.get(`/sheet/${sheetId}/musicxml`),
    ]);

  const sheet = {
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

  let newlyRegisteredInstrument = false;

  if (instrument) {
    try {
      const { data: registration } = await api.post(
        `/sheet/${sheetId}/register-instrument`,
        { instrument },
      );

      newlyRegisteredInstrument = Boolean(
        registration?.newly_registered,
      );
    } catch (err) {
      // Non-fatal — the sheet already loaded above. Most likely
      // cause is the backend not having this route yet.
      console.warn(
        'Could not register instrument association ' +
        '(sheet still loaded normally):',
        err,
      );
    }
  }

  return { sheet, newlyRegisteredInstrument };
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

/**
 * AI Practice Coach plan for a finished session. The backend builds it by
 * letting the local AI model read the session through MAIstro's MCP server,
 * and falls back to the rule-based plan if the model is unavailable, so this
 * always resolves with a plan for an existing session. Pass refresh=true to
 * ask for a new plan instead of the saved one.
 */
export async function getPracticeCoach(sessionId, refresh = false) {
  const { data } = await api.get(`/session/${sessionId}/coach`, {
    params: refresh ? { refresh: true } : undefined,
  });
  return data;
}