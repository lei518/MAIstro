// Runs on the audio rendering thread (AudioWorkletGlobalScope), not
// the main thread — this is Fix 2 from the real-time latency work:
// ScriptProcessorNode ran on the main thread, where it queued behind
// React/OSMD work and only fired once every 2048 samples (~43ms at
// 48kHz). This worklet instead accumulates the incoming 128-sample
// render quanta into a much smaller frame (see FRAME_SAMPLES) and
// posts each one to the main thread as soon as it's full, so capture
// no longer has to wait for a large buffer to fill and no longer
// competes with rendering work at all.
//
// FRAME_SAMPLES is expressed in samples, not milliseconds, because
// this processor only knows the actual sample rate (the global
// `sampleRate`) once it's constructed — 384 samples is ~8ms at
// 48kHz, comfortably inside the 5-10ms range asked for.
const FRAME_SAMPLES = 384;

class PitchCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();

    const requested = options?.processorOptions?.frameSamples;

    this.frameSamples =
      Number.isFinite(requested) && requested > 0
        ? requested
        : FRAME_SAMPLES;

    this.buffer = new Float32Array(this.frameSamples);
    this.writeIndex = 0;
  }

  process(inputs) {
    const input = inputs[0];
    const channel = input && input[0];

    // No input yet (e.g. the graph is still warming up) — keep the
    // node alive so it starts producing frames the moment audio
    // arrives, rather than returning false and being torn down.
    if (!channel || channel.length === 0) {
      return true;
    }

    for (let i = 0; i < channel.length; i += 1) {
      this.buffer[this.writeIndex] = channel[i];
      this.writeIndex += 1;

      if (this.writeIndex >= this.frameSamples) {
        // currentTime here is AudioWorkletGlobalScope's own clock —
        // the same clock domain as the shared AudioContext's
        // currentTime (see audioClock.js) — so this timestamp is
        // directly comparable to it with no conversion.
        this.port.postMessage({
          samples: this.buffer.slice(),
          capturedAtAudioTime: currentTime,
        });

        this.writeIndex = 0;
      }
    }

    return true;
  }
}

registerProcessor('pitch-capture-processor', PitchCaptureProcessor);
