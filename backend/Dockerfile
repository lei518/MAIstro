FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    libasound2 \
    libasound2-dev \
    libportaudio2 \
    portaudio19-dev \
    ffmpeg \
    curl \
    && rm -rf /var/lib/apt/lists/*

COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install --no-cache-dir -r /app/backend/requirements.txt

# TFLite runtime for the CREPE pitch model (needed only when backend/models/crepe.tflite exists).
# ai-edge-litert is the maintained successor of tflite-runtime and works with numpy 2.
RUN pip install --no-cache-dir ai-edge-litert \
    || pip install --no-cache-dir tflite-runtime \
    || echo "WARNING: no TFLite runtime installed; CREPE will not load"

COPY backend /app/backend

EXPOSE 8000
CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"]
