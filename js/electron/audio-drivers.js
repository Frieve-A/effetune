import { rememberDiagnosticNames } from '../diagnostics/diagnostic-log.js';

// The native driver a platform uses unless the user chooses another one.
export function nativeDriverFor(platform) {
  return platform === 'win32' ? 'wasapi' : 'miniaudio';
}

export function isNativeDriver(driver, platform) {
  return driver === nativeDriverFor(platform) || platform === 'win32' && driver === 'asio';
}

const isAsioDevice = id => String(id).startsWith('asio:');

// One ASIO driver handles both directions, so only the input of the selected output driver can be used.
export function inputAvailableWithOutput(inputId, outputId) {
  return !isAsioDevice(inputId) || inputId === outputId;
}

export function inputFollowingOutput(inputId, outputId) {
  return isAsioDevice(inputId) && isAsioDevice(outputId) ? outputId : inputId;
}

export function driverName(platform, backend) {
  if (platform === 'win32') return backend?.toLowerCase() === 'asio' ? 'ASIO®' : 'WASAPI';
  if (platform === 'darwin') return 'Core Audio';
  switch (backend?.toLowerCase()) {
    case 'alsa': return 'ALSA';
    case 'pulseaudio': return 'PulseAudio';
    default: return 'PulseAudio / ALSA';
  }
}

export async function listDriverDevices(driver, defaultLabel) {
  const result = await window.electronAPI.audioEngine.list(driver);
  const devices = [];
  for (const [key, kind] of [['inputs','audioinput'], ['outputs','audiooutput']]) {
    const entries = (result[key] || []).map(item => ({
      kind, deviceId: item.id, groupId: item.id, label: item.name, channels: item.channels
    }));
    rememberDiagnosticNames('id', entries.map(item => item.deviceId));
    rememberDiagnosticNames('device', entries.map(item => item.label));
    // ASIO has no system default output, so the user always chooses a driver.
    if (driver === 'asio' && kind === 'audiooutput') {
      devices.push(...entries);
      continue;
    }
    const selected = (result[key] || []).find(item => item.isDefault);
    devices.push({kind, deviceId:'default', groupId:selected?.id || '', label:defaultLabel,
      ...(selected && { channels: selected.channels })}, ...entries);
  }
  return {devices, backend:result.backend, backends:result.backends, ok:result.ok};
}

// Keep the shown device when the new list has the same ID or name; otherwise fall back to the default,
// or to the first device when the list has no default.
export function selectDriverDevice(devices, id, label) {
  if (devices.some(item => item.deviceId === id)) return id;
  return (devices.find(item => label && item.label === label) ??
    devices.find(item => item.deviceId === 'default') ?? devices[0])?.deviceId;
}
