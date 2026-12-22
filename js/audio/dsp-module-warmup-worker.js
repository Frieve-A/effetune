import { instantiateDspBinding } from './dsp-engine-binding.js';
import { DSP_PARAM_PACKERS } from './dsp-params.generated.js';

// V8 can defer compiling the decoder until the first harmony result. Run it in
// this disposable instance so the audio worklet shares code only, never state.
function warmUpNoteSpectrogram(binding, sampleRate) {
    const blockSize = 128;
    const type = 'NoteSpectrogramPlugin';
    const packer = DSP_PARAM_PACKERS.get(type);
    binding.createEngine();
    if (binding.prepare(sampleRate, 1, blockSize, 0) !== 0) throw new Error('DSP warm-up preparation failed');
    const id = binding.createInstance(type);
    if (!id || binding.instanceSetParams(id, packer.pack({ ck: true, te: true }), packer.hash) !== 0) {
        throw new Error('Note Spectrogram warm-up setup failed');
    }
    // One 20 ms hop collects input and the next completes the first inference.
    const hop = Math.round(sampleRate * 0.02);
    const { combined, offsets } = binding.getArenaViews();
    for (let start = 0; start < 2 * hop; start += blockSize) {
        for (let i = 0; i < blockSize; i++) {
            combined[i] = 0.1 * Math.sin(2 * Math.PI * 440 * (start + i) / sampleRate);
        }
        const status = binding.instanceProcess(id, offsets.combined, 1, blockSize, start / sampleRate);
        if (status !== 0) throw new Error(`Note Spectrogram warm-up returned ${status}`);
    }
}

self.onmessage = async event => {
    let binding;
    try {
        const { sampleRate } = event.data;
        const module = event.data.module ?? await WebAssembly.compile(event.data.bytes);
        binding = await instantiateDspBinding(module);
        const status = binding.exports.et_rhythm_analyzer_warm_up(sampleRate);
        if (status !== 0) throw new Error(`Rhythm Analyzer warm-up returned ${status}`);
        warmUpNoteSpectrogram(binding, sampleRate);
        self.postMessage({ module });
    } catch (error) {
        self.postMessage({ error: error?.message || String(error) });
    } finally {
        binding?.close();
    }
};
