import { AudioEncoder } from '../audio/audio-encoder.js';
import { resampleWindowedSinc } from '../utils/measurement-dsp/resample.js';
import { parseIrAudioHeader } from './audio-header-metadata.js';
import { createIrKernelAsset, resolveIrProcessingConfig } from './ir-plugin-contract.js';
import { createIrPreparationWorkerClient } from './ir-preparation-worker-client.js';
import { getDefaultIrLibraryService } from './service.js';

export const ROOM_IR_SAMPLE_RATE = 48000;
export const ROOM_IR_PROCESSING = Object.freeze({ cm: 'indep', lt: '128', cr: 'auto' });

export async function decodeRoomIr(bytes) {
  const { channels, sampleRate } = parseIrAudioHeader(bytes);
  if (channels !== 2 || sampleRate !== ROOM_IR_SAMPLE_RATE) {
    throw new Error('Incorrect room impulse response format');
  }
  const Context = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  const buffer = await new Context(channels, 1, sampleRate).decodeAudioData(bytes);
  return { sampleRate, channels: [buffer.getChannelData(0), buffer.getChannelData(1)] };
}

async function library() {
  return globalThis.window?.irLibraryService || getDefaultIrLibraryService();
}

export async function saveRoomIr({ channels, sampleRate }, { isCurrent } = {}) {
  const encoder = new AudioEncoder();
  const wav = encoder.encodeWav({
    numberOfChannels: channels.length,
    length: channels[0].length,
    sampleRate,
    getChannelData: index => channels[index]
  }, 'float32');
  const file = new File([wav], 'Room Tuning Reverb.wav', { type: wav.type });
  const service = await library();
  const { imported } = await service.importFiles([file], { isCurrent });
  return imported[0]?.irId || null;
}

export async function loadRoomIr(irId, isCurrent) {
  const service = await library();
  // Request the fixed original rate even through the extension's library client.
  return service.resolveDecodedPcm(irId, ROOM_IR_SAMPLE_RATE, {
    decode: decodeRoomIr,
    resample: pcm => pcm,
    roomTuningOriginal: true,
    isCurrent
  });
}

export async function prepareRoomIrKernel(pcm, {
  sampleRate, outputChannelCount = 2, channel
}, { emit } = {}) {
  const config = resolveIrProcessingConfig({
    sampleRate,
    channelCount: pcm.channels.length,
    engineChannels: outputChannelCount,
    channel,
    channelMode: ROOM_IR_PROCESSING.cm,
    latency: ROOM_IR_PROCESSING.lt,
    convolutionRate: ROOM_IR_PROCESSING.cr
  });
  if (!config.valid || config.processingChannels !== 2 || pcm.channels.length !== 2) {
    throw new Error(config.message || 'Room impulse responses require a stereo channel pair');
  }
  // Resampling changes the discrete impulse sum in proportion to the frame rate.
  // The shared kernel applies sqrt(rateDivider) when it interpolates the Wet path.
  const gain = pcm.sampleRate / config.sampleRate / Math.sqrt(config.rateDivider);
  const channels = pcm.channels.map(channel => {
    if (pcm.sampleRate === config.sampleRate) {
      return gain === 1 ? channel : channel.map(sample => sample * gain);
    }
    const converted = resampleWindowedSinc(channel, pcm.sampleRate, config.sampleRate);
    for (let i = 0; i < converted.length; i++) converted[i] *= gain;
    return converted;
  });
  const worker = emit ? null : createIrPreparationWorkerClient();
  try {
    const { descriptor, prepared } = await createIrKernelAsset(config, {
      channels, sampleRate: config.sampleRate
    }, emit || (request => worker.emit(request)), 1);
    return { descriptor, truncated: prepared.analysis.truncated };
  } finally {
    worker?.close();
  }
}
