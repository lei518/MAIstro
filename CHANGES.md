# MAIstro: hardware microphone + CREPE patch

Copy the files in `maistro/` over your project (same paths), or review `hardware_crepe.patch` first.
Commit your working tree before copying.

| File | Change | Why |
|---|---|---|
| `backend/models/crepe.tflite` | new (CREPE *tiny*, float32, 2 MB) | The backend loads this path; `.gitignore` excludes `*.tflite`, so copy it by hand on the Pi |
| `backend/model.py` | try `ai_edge_litert` first, then `tflite_runtime`, then TensorFlow; 2 threads | The old loader never tried LiteRT; `tflite-runtime` wheels can clash with the pinned numpy 2 |
| `backend/audio.py` | open I2S device as stereo (falls back to mono), use `MAISTRO_AUDIO_CHANNEL`, numeric or named device, `flush()`, clearer errors, self-test uses the rolling window | The SPH0645 sends on one stereo slot; the old code opened 1 channel and always took channel 0 |
| `backend/main.py` | mic opened once at startup and kept open; rolling analysis window for the hardware source; window-centre time correction; optional silence gate | Avoids the capture start-up transient on the first notes; makes the window a tunable |
| `backend/settings.py` | `MAISTRO_AUDIO_CHANNEL`, `MAISTRO_AUDIO_KEEP_OPEN`, `MAISTRO_PITCH_HARDWARE_WINDOW_MS` (default = old 25 ms), `MAISTRO_PITCH_HARDWARE_LATENCY_MS`, `MAISTRO_PITCH_MIN_RMS` | New knobs, defaults keep current behaviour |
| `backend/Dockerfile` | installs `ai-edge-litert` (fallback `tflite-runtime`) | The image had no TFLite runtime, so CREPE could not load |
| `frontend/Dockerfile`, `docker-compose.yml`, `.env.example` | `VITE_AUDIO_SOURCE` build arg | The frontend's audio source is fixed at BUILD time; without this it always runs in browser mode |
| `.dockerignore` | new | Keeps `.git`, `.venv`, Windows `node_modules` and local databases out of the Docker build |

## Turning hardware mode on (on the Pi, in `.env`)

    MAISTRO_AUDIO_SOURCE=hardware
    VITE_AUDIO_SOURCE=hardware
    MAISTRO_AUDIO_DEVICE=voicehat
    MAISTRO_AUDIO_CHANNEL=0
    OMR_SERVICE_URL=http://<laptop-ip>:8100/convert-sheet

then `docker compose up -d --build` and check `curl localhost:8000/health` says `crepe-tflite`.

## Known limits (not changed here)

In hardware mode the backend finds the expected note from time elapsed since the WebSocket opened,
so pause/resume and repeats are not followed (the browser source uses the frontend's own cursor).
