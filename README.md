# MAIstro

An AI-powered music practice assistant built for wind instrument students. MAIstro listens to a musician play through sheet music, detects the pitch in real time, and gives immediate visual feedback on accuracy and timing. After each session it generates a personalized practice plan using a local AI coach.

---

## Overview

MAIstro runs on two devices on the same local network:

| Device | Role |
|---|---|
| Raspberry Pi 5 | Captures audio, runs pitch detection, serves the web app and API, stores session data |
| Laptop | Runs Audiveris for sheet music recognition and hosts the Ollama LLM for the practice coach |

No cloud services are used. All audio, session data and AI processing stay on the local network.

---

## Features

- Upload a PNG or JPG sheet image and get it converted to MusicXML automatically
- Follow along with a metronome and count-in
- Real-time pitch detection using CREPE (convolutional neural network, TFLite)
- Immediate visual feedback: green for in tune, amber for slightly off, red for wrong notes
- Difficulty rating for each piece (Beginner, Intermediate, Advanced)
- Practice history and per-session accuracy scores
- AI Practice Coach powered by a local Ollama LLM (qwen2.5:3b)
- Targeted Practice mode to focus on specific measures
- MCP server for structured access to session data and tools

---

## Hardware

| Component | Detail |
|---|---|
| Single-board computer | Raspberry Pi 5 |
| Microphone | Knowles SPH0645LM4H I2S MEMS microphone |
| Display | Touchscreen (UI designed for 1024 × 600) |
| Audio output | Audio adapter connected to in-ear monitors (IEM) |
| Laptop | Runs Audiveris and Ollama on the same local network |

---

## Tech Stack

| Layer | Technology |
|---|---|
| Backend | FastAPI, Python 3.11, Uvicorn |
| Frontend | React 19, Vite, Tailwind CSS, OpenSheetMusicDisplay, Zustand |
| Pitch detection | CREPE tiny (TFLite via LiteRT) |
| Sheet recognition | Audiveris (OMR), music21 |
| AI coach | Ollama with qwen2.5:3b, MCP Python SDK |
| Database | SQLite (WAL mode) |
| Deployment | Docker Compose |

---

## Project Structure

```
backend/          FastAPI backend, pitch detection, coach, MCP server
backend/models/   CREPE TFLite model file
frontend/         React app
laptop_omr/       Audiveris OMR service (runs on the laptop)
scripts/          Setup and utility scripts
config/           Configuration files
docker-compose.yml
.env.example      Environment variables for browser mode
.env.pi.example   Environment variables for hardware mode (Pi)
```

---

## Getting Started

### Requirements

**Raspberry Pi**
- Raspberry Pi OS 64-bit (Bookworm or later)
- Docker and Docker Compose plugin
- SPH0645LM4H I2S microphone wired to the GPIO header
- Audio adapter and IEM connected to the audio output

**Laptop**
- Python 3.11 or later
- [Audiveris](https://github.com/Audiveris/audiveris) installed
- [Ollama](https://ollama.com) with the `qwen2.5:3b` model pulled

---

### 1. Start the laptop services

**OMR service** (converts sheet images to MusicXML):

```powershell
cd laptop_omr
py -3 -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
$env:AUDIVERIS_CMD="C:\Program Files\Audiveris\Audiveris.exe"
uvicorn main:app --host 0.0.0.0 --port 8100
```

Check it is running: `http://localhost:8100/health`

**Ollama** (AI practice coach):

```bash
ollama pull qwen2.5:3b
ollama serve
```

Find the laptop IP address (you will need it for the Pi):

```powershell
ipconfig
```

---

### 2. Set up the Raspberry Pi

Run the bootstrap script to install Docker and audio libraries:

```bash
bash scripts/bootstrap_pi.sh
```

Enable I2S in `/boot/firmware/config.txt`:

```text
dtparam=i2s=on
dtoverlay=googlevoicehat-soundcard
```

Reboot, then check that the microphone appears:

```bash
arecord -l
```

---

### 3. Add the CREPE model

Download or copy the CREPE tiny TFLite model to:

```
backend/models/crepe.tflite
```

The backend will not start without this file.

---

### 4. Configure environment variables

```bash
cp .env.pi.example .env
nano .env
```

Set the laptop IP address:

```env
MAISTRO_AUDIO_SOURCE=hardware
OMR_SERVICE_URL=http://<LAPTOP_IP>:8100/convert-sheet
MAISTRO_OLLAMA_URL=http://<LAPTOP_IP>:11434
```

For development without the Pi microphone, use browser mode:

```env
MAISTRO_AUDIO_SOURCE=browser
```

---

### 5. Run with Docker Compose

```bash
docker compose up -d --build
```

Open the app: `http://raspberrypi.local:3000`

API docs: `http://raspberrypi.local:8000/docs`

Health check:

```bash
curl http://localhost:8000/health
```

### Running the tests

The backend tests (practice-result scoring) need only Python and pytest, not the full
backend requirements. From the repository root:

```bash
pip install -r backend/requirements-dev.txt
python -m pytest backend/tests
```

---

## Usage

1. Open the dashboard on the Pi touchscreen or any browser on the same network.
2. Upload a PNG or JPG image of a sheet music page.
3. Wait for the score to appear in the viewer.
4. Select an instrument and set the tempo.
5. Click **Start Practice** and play along.
6. Watch the real-time pitch feedback on the score.
7. Click **End Practice** to see the session summary and AI coach plan.

---

## API Reference

| Method | Endpoint | Description |
|---|---|---|
| GET | `/health` | Service status and pitch engine info |
| POST | `/upload-sheet` | Upload a sheet image (multipart/form-data) |
| POST | `/session/start` | Start a practice session |
| POST | `/session/{id}/end` | End a session and compute stats |
| GET | `/stats/{id}` | Session accuracy and mistake data |
| GET | `/session/{id}/coach` | Get the AI practice plan |
| WS | `/ws/practice/{session_id}` | Real-time pitch WebSocket |

---

## MCP Server

MAIstro includes a read-only MCP server (`backend/mcp_server.py`) for AI tool access to session data. It runs as a separate service on port 8001 and is used by the AI Practice Coach.

Available tools: `get_sheet_metadata`, `get_session_summary`, `get_session_mistakes`, `get_difficult_measures`, `get_practice_history`, `get_pitch_accuracy`, `get_note_details`

Available resources: `maistro://sheet/{sheet_id}/musicxml`, `maistro://session/{session_id}/mistakes`

---

## Troubleshooting

**Audiveris returns an error**
- Check the path to the Audiveris executable is correct.
- Open the image in Audiveris manually to confirm it can be read.
- Low-quality, skewed or handwritten images may not convert correctly.

**Pi cannot reach the laptop OMR service**
- Confirm both devices are on the same Wi-Fi or LAN.
- Allow port 8100 through the laptop firewall.
- Use the laptop IPv4 address, not `localhost`.

**No microphone detected**
- Run `arecord -l` and confirm the device appears.
- Check the I2S device tree overlay in `/boot/firmware/config.txt`.
- Use `MAISTRO_AUDIO_SOURCE=browser` for testing without the hardware microphone.

**Health check shows wrong pitch engine**
- Confirm `backend/models/crepe.tflite` exists.
- Restart the backend: `docker compose restart backend`

---

## License

For academic and educational use. See individual component licenses for Audiveris, CREPE, Ollama and other third-party tools.