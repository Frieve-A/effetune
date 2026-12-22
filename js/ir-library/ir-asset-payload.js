export const IR_ASSET_FORMAT_TAG = 1;
export const IR_ASSET_HEADER_BYTES = 32;
export const IR_ASSET_MAGIC = 0x31415445;

export const IR_ASSET_TOPOLOGY = Object.freeze({
  unspecified: 0,
  mono: 1,
  independent: 2,
  trueStereo: 3,
  matrix: 4
});

const MAX_CHANNELS = 16;
const MAX_MATRIX_PATHS = 32;
const MATRIX_PATH_BYTES = 12;

function validateChannels(channels, topology) {
  const limit = topology === IR_ASSET_TOPOLOGY.matrix ? MAX_MATRIX_PATHS : MAX_CHANNELS;
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > limit) {
    throw new TypeError(`IR channels must contain between 1 and ${limit} Float32Array values`);
  }
  const frames = channels[0] instanceof Float32Array ? channels[0].length : 0;
  if (frames === 0) throw new TypeError('IR channels must not be empty');
  for (const channel of channels) {
    if (!(channel instanceof Float32Array) || channel.length !== frames) {
      throw new TypeError('IR channels must be equally sized Float32Array values');
    }
    for (const sample of channel) {
      if (!Number.isFinite(sample)) throw new TypeError('IR samples must be finite');
    }
  }
  return frames;
}

function validateTopology(topology, paths, channelCount) {
  if (!Number.isInteger(topology) || topology < 0 || topology > IR_ASSET_TOPOLOGY.matrix) {
    throw new TypeError('IR topology must be a supported integer enum value');
  }
  if (topology !== IR_ASSET_TOPOLOGY.matrix) {
    if (paths !== undefined && paths.length !== 0) {
      throw new TypeError('IR paths are only valid for matrix topology');
    }
    return [];
  }
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_MATRIX_PATHS) {
    throw new TypeError(`Matrix topology requires between 1 and ${MAX_MATRIX_PATHS} paths`);
  }
  return paths.map(path => {
    const inputSlot = path?.inputSlot;
    const outputSlot = path?.outputSlot;
    const irChannel = path?.irChannel;
    if (![inputSlot, outputSlot, irChannel].every(Number.isSafeInteger) ||
        inputSlot < 0 || inputSlot > 0xffffffff || outputSlot < 0 || outputSlot > 0xffffffff ||
        irChannel < 0 || irChannel >= channelCount) {
      throw new TypeError('Matrix paths require non-negative slots and a valid IR channel');
    }
    return { inputSlot, outputSlot, irChannel };
  });
}

export function buildIrAssetPayload({
  channels,
  sampleRate,
  topology = IR_ASSET_TOPOLOGY.unspecified,
  paths
}) {
  const frames = validateChannels(channels, topology);
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || sampleRate > 0xffffffff) {
    throw new TypeError('IR sample rate must be a positive 32-bit integer');
  }
  const matrixPaths = validateTopology(topology, paths, channels.length);
  const pathBytes = matrixPaths.length * MATRIX_PATH_BYTES;
  const sampleBytes = channels.length * frames * Float32Array.BYTES_PER_ELEMENT;
  const payload = new ArrayBuffer(IR_ASSET_HEADER_BYTES + pathBytes + sampleBytes);
  const view = new DataView(payload);

  view.setUint32(0, IR_ASSET_MAGIC, true);
  view.setUint32(4, channels.length, true);
  view.setUint32(8, frames, true);
  view.setUint32(12, sampleRate, true);
  view.setUint32(16, topology, true);
  view.setUint32(20, matrixPaths.length, true);

  let offset = IR_ASSET_HEADER_BYTES;
  for (const path of matrixPaths) {
    view.setUint32(offset, path.inputSlot, true);
    view.setUint32(offset + 4, path.outputSlot, true);
    view.setUint32(offset + 8, path.irChannel, true);
    offset += MATRIX_PATH_BYTES;
  }
  for (const channel of channels) {
    for (const sample of channel) {
      view.setFloat32(offset, sample, true);
      offset += Float32Array.BYTES_PER_ELEMENT;
    }
  }

  return payload;
}

// Replace the short speaker matrix and optional long room response atomically.
// The transport sees one opaque ETA1 channel. Each nested IR keeps its own length.
export function packSpeakerVirtualizerAsset(matrix, tail = null) {
  const contentBytes = matrix.byteLength + (tail?.byteLength ?? 0);
  const bytes = new Uint8Array(IR_ASSET_HEADER_BYTES + contentBytes);
  const header = new DataView(bytes.buffer);
  header.setUint32(0, IR_ASSET_MAGIC, true);
  header.setUint32(4, 1, true);
  header.setUint32(8, contentBytes / Float32Array.BYTES_PER_ELEMENT, true);
  header.setUint32(12, new DataView(matrix).getUint32(12, true), true);
  bytes.set(new Uint8Array(matrix), IR_ASSET_HEADER_BYTES);
  if (tail) bytes.set(new Uint8Array(tail), IR_ASSET_HEADER_BYTES + matrix.byteLength);
  return bytes.buffer;
}

// The packaged length counts opaque words rather than response samples.
// Analysis needs the longest actual response in the packet.
export function speakerVirtualizerAssetFrames(payload) {
  if (!(payload instanceof ArrayBuffer) || payload.byteLength < IR_ASSET_HEADER_BYTES) return 0;
  const header = new DataView(payload);
  if (header.getUint32(0, true) !== IR_ASSET_MAGIC) return 0;
  const topology = header.getUint32(16, true);
  if (topology === IR_ASSET_TOPOLOGY.trueStereo) return header.getUint32(8, true);
  if (topology !== IR_ASSET_TOPOLOGY.unspecified || payload.byteLength < 2 * IR_ASSET_HEADER_BYTES) return 0;
  const matrix = new DataView(payload, IR_ASSET_HEADER_BYTES);
  if (matrix.getUint32(0, true) !== IR_ASSET_MAGIC || matrix.getUint32(16, true) !== IR_ASSET_TOPOLOGY.matrix) return 0;
  const matrixFrames = matrix.getUint32(8, true);
  const tailOffset = 2 * IR_ASSET_HEADER_BYTES + matrix.getUint32(20, true) * MATRIX_PATH_BYTES +
    matrix.getUint32(4, true) * matrixFrames * Float32Array.BYTES_PER_ELEMENT;
  if (tailOffset === payload.byteLength) return matrixFrames;
  if (tailOffset + IR_ASSET_HEADER_BYTES > payload.byteLength) return 0;
  const tail = new DataView(payload, tailOffset);
  if (tail.getUint32(0, true) !== IR_ASSET_MAGIC || tail.getUint32(16, true) !== IR_ASSET_TOPOLOGY.trueStereo) return 0;
  return Math.max(matrixFrames, tail.getUint32(8, true));
}
