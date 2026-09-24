from __future__ import annotations

import asyncio
import queue
import threading
from typing import Optional

import numpy as np

from . import settings


def _parse_device(device: Optional[str]):
    """MAISTRO_AUDIO_DEVICE can be an index ("2") or a name substring ("voicehat")."""
    if device is None:
        return None
    device = str(device).strip()
    return int(device) if device.isdigit() else device


class AudioStreamer:
    """Raspberry Pi hardware audio reader using sounddevice/ALSA.

    The I2S microphone (SPH0645) is a stereo-slot device: the mic speaks in the left slot
    (SEL low) or the right slot (SEL high) and the other slot is silent. The stream is
    therefore opened with 2 channels when the device allows it, and the configured
    channel (MAISTRO_AUDIO_CHANNEL) is used as the mono signal.

    The callback is intentionally small: it only copies mono samples into a queue.
    Pitch inference happens outside the callback so the audio driver is not blocked.
    """

    def __init__(
        self,
        sample_rate: int = settings.AUDIO_SAMPLE_RATE,
        device: Optional[str] = settings.AUDIO_DEVICE,
        channel: int = settings.AUDIO_CHANNEL,
    ):
        self.sample_rate = int(sample_rate)
        self.device = device
        self.channel = int(channel)
        self._q: queue.Queue[np.ndarray] = queue.Queue(maxsize=128)
        self._stream = None
        self._lock = threading.Lock()
        self._running = False
        self._opened_channels = 0

    @property
    def is_running(self) -> bool:
        return self._running

    @property
    def queue_size(self) -> int:
        return self._q.qsize()

    def state(self) -> dict:
        return {
            "sample_rate": self.sample_rate,
            "device": self.device or "default",
            "channel": self.channel,
            "opened_channels": self._opened_channels,
            "is_running": self.is_running,
            "queue_size": self.queue_size,
            "source": settings.AUDIO_SOURCE,
        }

    def _make_callback(self):
        channel = self.channel

        def callback(indata, frames, time_info, status):  # noqa: ANN001
            # Do not print inside the callback (real-time thread); status is ignored on purpose.
            arr = np.asarray(indata, dtype=np.float32)
            if arr.ndim > 1:
                mono = arr[:, min(channel, arr.shape[1] - 1)]
            else:
                mono = arr
            try:
                self._q.put_nowait(mono.copy())
            except queue.Full:
                try:
                    self._q.get_nowait()
                    self._q.put_nowait(mono.copy())
                except queue.Empty:
                    pass

        return callback

    def start(self) -> None:
        with self._lock:
            if self._running:
                return
            try:
                import sounddevice as sd
            except ImportError as exc:
                raise RuntimeError("sounddevice is not installed. Install backend requirements on the Pi.") from exc

            blocksize = max(256, int(self.sample_rate * settings.PITCH_FRAME_MS / 1000))
            errors: list[str] = []
            last_error: Exception | None = None
            for n_channels in (2, 1):  # stereo I2S slot pair first, mono-only device second
                try:
                    stream = sd.InputStream(
                        samplerate=self.sample_rate,
                        channels=n_channels,
                        dtype="float32",
                        blocksize=blocksize,
                        latency="low",  # PortAudio's default ("high") buffers ~100+ ms before we see any audio
                        device=_parse_device(self.device),
                        callback=self._make_callback(),
                    )
                    stream.start()
                except Exception as exc:  # noqa: BLE001 - PortAudioError, ValueError for unknown device, ...
                    last_error = exc
                    errors.append(f"{n_channels} channel(s): {exc}")
                    continue
                self._stream = stream
                self._opened_channels = n_channels
                self._running = True
                return
            raise RuntimeError(
                f"Could not open audio input device {self.device or 'default'!r} at "
                f"{self.sample_rate} Hz ({'; '.join(errors)}). Run `python -m sounddevice` to list devices "
                "and set MAISTRO_AUDIO_DEVICE."
            ) from last_error

    def drain(self) -> list[np.ndarray]:
        """Take every block currently queued (oldest first). Used to catch up when analysis
        has fallen behind the microphone."""
        blocks: list[np.ndarray] = []
        while True:
            try:
                blocks.append(self._q.get_nowait())
            except queue.Empty:
                return blocks

    def flush(self) -> None:
        """Discard queued audio (used between sessions while the stream stays open)."""
        while True:
            try:
                self._q.get_nowait()
            except queue.Empty:
                break

    def stop(self) -> None:
        with self._lock:
            if self._stream is not None:
                self._stream.stop()
                self._stream.close()
            self._stream = None
            self._running = False
        self.flush()

    async def read_frame(self, timeout: float = 0.5) -> Optional[np.ndarray]:
        loop = asyncio.get_running_loop()
        try:
            return await loop.run_in_executor(None, self._q.get, True, timeout)
        except queue.Empty:
            return None


if __name__ == "__main__":
    # Microphone + pitch self-test:   python -m backend.audio
    # Play a steady note; it prints the detected note using the same window the backend uses.
    # "backlog" is how many 25 ms blocks were waiting; it should stay at 0-1. If it keeps
    # growing, analysis on this machine is slower than real time.
    from .model import PitchEstimator
    from .utils import frequency_to_note_name

    streamer = AudioStreamer()
    estimator = PitchEstimator()
    streamer.start()
    streamer.flush()
    window = int(streamer.sample_rate * settings.PITCH_HARDWARE_WINDOW_MS / 1000)
    rolling = np.zeros(0, dtype=np.float32)
    print(f"Device: {streamer.device or 'default'}  channels opened: {streamer._opened_channels}  "
          f"using channel {streamer.channel}  engine: {estimator.engine}  window: {settings.PITCH_HARDWARE_WINDOW_MS} ms")
    print("Listening. Press Ctrl+C to stop.")
    try:
        while True:
            blocks = [streamer._q.get()] + streamer.drain()  # block for audio, then catch up: newest only
            rolling = np.concatenate([rolling, *blocks])[-window:]
            if rolling.size < window:
                continue
            ac = rolling - rolling.mean()
            rms = float(np.sqrt(np.mean(ac ** 2)))
            result = estimator.estimate(rolling, streamer.sample_rate)
            if result:
                print(f"rms={rms:.4f}  {result.frequency:8.2f} Hz  {frequency_to_note_name(result.frequency):>4}  "
                      f"confidence={result.confidence:.2f}  backlog={len(blocks) - 1}")
            else:
                print(f"rms={rms:.4f}  (silence)  backlog={len(blocks) - 1}")
    except KeyboardInterrupt:
        pass
    finally:
        streamer.stop()