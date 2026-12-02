export const SFZ_SIZE_LIMIT_MIB_OPTIONS = Object.freeze([64, 128, 256, 512, 1024]);
export const SFZ_DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
// Desktop keeps a larger default so common General MIDI banks (~250 MiB) and
// their decoded page cache stay resident instead of streaming from disk.
export const SFZ_DESKTOP_DEFAULT_MAX_MIB = 512;
export const SFZ_MAX_SUPPORTED_BYTES = 1024 * 1024 * 1024;
// Samples per prepared bank; matches SamplePageCache::kMaxSamples in the DSP.
export const SFZ_MAX_SAMPLES = 65536;

export function normalizeSfzSizeLimitMiB(value, fallbackMiB = SFZ_DEFAULT_MAX_BYTES / (1024 * 1024)) {
  return SFZ_SIZE_LIMIT_MIB_OPTIONS.includes(value) ? value : fallbackMiB;
}

function desktopHost() {
  const host = globalThis.window;
  return !!(host?.electronAPI || host?.electronIntegration?.isElectron === true);
}

export function getSfzMaxBytes(value, fallbackMiB = desktopHost()
  ? SFZ_DESKTOP_DEFAULT_MAX_MIB : SFZ_DEFAULT_MAX_BYTES / (1024 * 1024)) {
  return normalizeSfzSizeLimitMiB(value, fallbackMiB) * 1024 * 1024;
}

export function requireSfzMaxBytes(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > SFZ_MAX_SUPPORTED_BYTES) {
    throw new RangeError('Invalid SFZ size limit.');
  }
  return value;
}
