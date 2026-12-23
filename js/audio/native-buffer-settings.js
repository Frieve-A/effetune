const frameSizes = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096];

// Each setting uses the units of the backend that consumes it. Linux can change
// backends between sessions, so PulseAudio and ALSA keep separate preferences.
export const nativeBufferControls = {
  iosBufferMs: { label: 'targetMs', values: [0, 3, 5, 10, 20, 40, 60, 80], initial: 0 },
  wasapiBufferMs: { label: 'targetMs', values: [3, 4, 5, 6, 8, 10, 15, 20, 30, 40, 50, 60, 80], initial: 50 },
  coreAudioBufferFrames: { label: 'ioFrames', values: frameSizes, initial: 512 },
  pulseBufferMs: { label: 'targetMs', values: [5, 10, 15, 20, 25, 30, 40, 50, 60, 80], initial: 40 },
  alsaPeriodFrames: { label: 'periodFrames', values: frameSizes.slice(1), initial: 512 },
  alsaPeriods: { label: 'periods', values: [2, 3, 4, 5, 6, 7, 8], initial: 3 },
  androidBufferBursts: { label: 'bursts', values: [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, -1], initial: 0 }
};

export function nativeBufferFields(platform, backend) {
  if (platform === 'ios') return ['iosBufferMs'];
  // The ASIO driver's own control panel sets its buffer size.
  if (platform === 'win32') return backend?.toLowerCase() === 'asio' ? [] : ['wasapiBufferMs'];
  if (platform === 'darwin') return ['coreAudioBufferFrames'];
  if (platform === 'android') return ['androidBufferBursts'];
  switch (backend?.toLowerCase()) {
    case 'alsa': return ['alsaPeriodFrames', 'alsaPeriods'];
    case 'pulseaudio': return ['pulseBufferMs'];
    default: return [];
  }
}

export function bufferValue(key, preferences) {
  const { values, initial } = nativeBufferControls[key];
  return values.includes(preferences?.[key]) ? preferences[key] : initial;
}

export function desktopBufferSettings(preferences) {
  return Object.fromEntries(Object.keys(nativeBufferControls)
    .filter(key => key !== 'androidBufferBursts' && key !== 'iosBufferMs')
    .map(key => [key, bufferValue(key, preferences)]));
}
