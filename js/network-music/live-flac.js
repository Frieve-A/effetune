const SAMPLE_RATE = 44100;
const CHANNEL_COUNT = 2;
const MAX_ENCODER_QUEUED_FRAMES = SAMPLE_RATE * 2;

// Encodes 44.1 kHz / 16 bit / stereo interleaved PCM into an endless FLAC stream. The output is never finalized, so
// the STREAMINFO block keeps an unknown length; only the monotonically growing tail of the file reaches onData.
export async function createLiveFlacEncoder({ onData, onError = () => {}, load }) {
  const { Output, FlacOutputFormat, StreamTarget, AudioSampleSource, AudioSample } = await load();
  let sent = 0; let frames = 0; let closed = false; let processing = false; let queuedFrames = 0;
  const queue = [];
  const writable = new WritableStream({ write(chunk) {
    if (closed) return;
    const end = chunk.position + chunk.data.length;
    if (end <= sent) return;
    onData(chunk.data.slice(Math.max(0, sent - chunk.position)));
    sent = end;
  } });
  const output = new Output({ format: new FlacOutputFormat({ appendOnly: true }), target: new StreamTarget(writable, { chunked: false }) });
  const source = new AudioSampleSource({ codec: 'flac' });
  output.addAudioTrack(source);
  await output.start();
  async function drain() {
    if (processing) return;
    processing = true;
    while (queue.length) {
      if (closed) break;
      const { samples, timestamp } = queue.shift();
      const sample = new AudioSample({ data: samples, format: 's16', numberOfChannels: CHANNEL_COUNT, sampleRate: SAMPLE_RATE, timestamp });
      try { await source.add(sample); } catch (error) { if (!closed) onError(error); } finally {
        sample.close();
        queuedFrames -= samples.length / CHANNEL_COUNT;
      }
    }
    processing = false;
    if (closed) await output.cancel().catch(() => {});
  }
  return {
    write(samples) {
      if (closed) return false;
      const count = samples.length / CHANNEL_COUNT;
      if (queuedFrames + count > MAX_ENCODER_QUEUED_FRAMES) return false;
      queue.push({ samples: samples.slice(), timestamp: frames / SAMPLE_RATE });
      frames += count;
      queuedFrames += count;
      void drain();
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      queue.length = 0;
      if (!processing) void output.cancel().catch(() => {});
    }
  };
}
