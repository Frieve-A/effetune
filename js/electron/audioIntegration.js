/**
 * Audio integration module for EffeTune
 * Provides audio device functionality in Electron and browser builds
 */
import { recordDiagnosticEvent, rememberDiagnosticNames } from '../diagnostics/diagnostic-log.js';
import {
  IOS_DEFAULT_SAMPLE_RATE,
  mergeWebAudioPreferences,
  normalizeWebAudioPreferences
} from './webSettingsStorage.js';
import {
  isMidiDeviceOnlyChange,
  isPlayerPreferenceOnlyChange,
  loadAudioPreferences,
  pickPlayerPreferences,
  saveAudioPreferences
} from './audio-preference-store.js';
import { APP_AUDIO_INPUT_DEVICE_ID, NO_AUDIO_INPUT_DEVICE_ID, SYSTEM_AUDIO_INPUT_DEVICE_ID } from '../audio/audio-device-constants.js';
import { findPreferredOutputDevice } from '../audio/output-device-selection.js';
import { bindAppAudioPicker } from './app-audio-picker.js';
import { evaluateSystemAudioGuard } from '../audio/system-audio-guard.js';
import { isAndroidHost, getAndroidBridge } from '../android/bridge.js';
import { isIOSHost, getIOSBridge } from '../ios/bridge.js';
import { nativeBufferControls, nativeBufferFields, bufferValue, desktopBufferSettings } from '../audio/native-buffer-settings.js';
import { channelMapFor, withChannelMap } from '../audio/device-channel-maps.js';
import { channelMapSummary, openChannelMapDialog } from './channel-map-dialog.js';
import { bindMidiDeviceSettings } from '../midi/device-settings.js';
import { computeAutoTarget, getLoudnessClient } from '../ui/audio-player/replay-gain.js';
import { nativeDriverFor, isNativeDriver, driverName, listDriverDevices, selectDriverDevice, inputAvailableWithOutput,
  inputFollowingOutput } from './audio-drivers.js';
import { iosAudioDriver } from '../ios/audio-engine.js';
const ASIO_TRADEMARK = 'ASIO is a registered trademark of Steinberg Media Technologies GmbH.';
export { isPlayerPreferenceOnlyChange, loadAudioPreferences, saveAudioPreferences };

/**
 * Get available audio devices
 * @param {boolean} isElectron - Whether running in Electron environment
 * @returns {Promise<Array>} List of audio devices
 */
export async function getAudioDevices(isElectron, iosRoutes) {
  if (isIOSHost()) {
    const { inputs, outputs } = iosRoutes ?? await getIOSBridge().request('audio.routes');
    const defaultLabel = window.uiManager?.t('dialog.audioConfig.driver.defaultDevice');
    return [
      { deviceId: 'default', kind: 'audioinput', label: defaultLabel },
      ...inputs.map(device => ({ deviceId: device.id, label: device.label, kind: 'audioinput' })),
      { deviceId: 'default', kind: 'audiooutput', label: outputs.map(device => device.label).join(', ') || defaultLabel }
    ];
  }
  if (isAndroidHost()) {
    const devices = await getAndroidBridge().request('audio.devices');
    // Native id 0 is the system default route; the dialog adds the single None input itself.
    const defaultLabel = window.uiManager?.t('dialog.audioConfig.driver.defaultDevice');
    return ['inputs', 'outputs'].flatMap(key => {
      const kind = key === 'inputs' ? 'audioinput' : 'audiooutput';
      return [{ deviceId: 'default', label: defaultLabel, kind,
        ...(key === 'outputs' && devices.defaultOutputChannelCounts && { channelCounts: devices.defaultOutputChannelCounts }) },
        ...devices[key].map(device => ({ deviceId: String(device.id), label: device.label, kind,
          ...(device.channelCounts && { channelCounts: device.channelCounts }) }))];
    });
  }
  try {
    // First try to get devices from Electron's main process
    if (isElectron) {
      try {
        const result = await window.electronAPI.getAudioDevices();
        if (result.success && result.devices && result.devices.length > 0) {
          return result.devices;
        }
      } catch (electronError) {
        console.warn('Failed to get audio devices from Electron API:', electronError);
        // Continue to browser API fallback
      }
    }
    
    // If Electron API fails or returns no devices, try browser's API directly
    // This is especially important for output devices which can be enumerated
    // even when microphone permission is denied
    if (typeof navigator !== 'undefined' && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      try {
        console.log('Trying to enumerate devices using browser API');
        const devices = await navigator.mediaDevices.enumerateDevices();
        
        // Process and return the devices
        return devices.map(device => ({
          deviceId: device.deviceId,
          kind: device.kind,
          groupId: device.groupId,
          label: device.label || (device.kind === 'audioinput'
            ? 'Microphone (no permission)'
            : device.kind === 'audiooutput'
              ? `Speaker ${device.deviceId.substring(0, 5)}`
              : 'Unknown device')
        }));
      } catch (browserError) {
        console.warn('Failed to enumerate devices using browser API:', browserError);
      }
    }
    
    // If we still have no devices, create default placeholders
    // This ensures the user can at least select the default devices
    return [
      { deviceId: 'default', kind: 'audioinput', label: 'Default Microphone' },
      { deviceId: 'default', kind: 'audiooutput', label: 'Default Speaker' }
    ];
  } catch (error) {
    console.error('Failed to get audio devices:', error);
    // Return default devices as fallback
    return [
      { deviceId: 'default', kind: 'audioinput', label: 'Default Microphone' },
      { deviceId: 'default', kind: 'audiooutput', label: 'Default Speaker' }
    ];
  }
}

function getOutputDeviceSupport(isElectron) {
  if (isIOSHost()) return { supported: false };
  if (isAndroidHost()) return { supported: true, reason: '' };
  if (isElectron) {
    return { supported: true, reason: '' };
  }

  if (window.isSecureContext === false) {
    return { supported: false, reasonKey: 'dialog.audioConfig.outputDevice.secureContextRequired' };
  }

  const audioContextPrototype = window.AudioContext?.prototype || window.webkitAudioContext?.prototype;
  const hasAudioContextSink = typeof audioContextPrototype?.setSinkId === 'function';
  const hasElementSink = typeof window.HTMLMediaElement?.prototype?.setSinkId === 'function' ||
    (typeof globalThis.Audio !== 'undefined' && typeof globalThis.Audio.prototype?.setSinkId === 'function');
  const hasUserSelection = typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.selectAudioOutput === 'function';

  if (!hasAudioContextSink && !hasElementSink) {
    return { supported: false, reasonKey: 'dialog.audioConfig.outputDevice.unsupportedBrowser' };
  }

  return {
    supported: true,
    reason: '',
    hasAudioContextSink,
    hasElementSink,
    hasUserSelection
  };
}

function replaceOptions(select, devices, selectedValue) {
  if (!select) return;
  select.innerHTML = '';
  devices.forEach(device => {
    const option = document.createElement('option');
    option.value = device.deviceId;
    option.textContent = device.label || (device.kind === 'audioinput' ? 'Default Microphone' : 'Default Speaker');
    option.selected = device.deviceId === selectedValue;
    select.appendChild(option);
  });
  select.value = devices.some(device => device.deviceId === selectedValue)
    ? selectedValue
    : (devices[0]?.deviceId || 'default');
}

function getSelectedInputDeviceId(options, selectedValue, physicalInputs) {
  if (options.some(device => device.deviceId === selectedValue)) {
    return selectedValue;
  }
  return selectedValue === APP_AUDIO_INPUT_DEVICE_ID ? NO_AUDIO_INPUT_DEVICE_ID :
    physicalInputs[0]?.deviceId || NO_AUDIO_INPUT_DEVICE_ID;
}

function audioPipelineConfigurationEqual(left, right) {
  if (!left || !right) return false;
  const defaults = {
    audioDriver: 'standard',
    outputDeviceId: 'default',
    sampleRate: 96000,
    resamplingQuality: 'standard',
    useInputWithPlayer: false,
    useWasmDsp: true,
    outputChannels: 2,
    latencyHint: 'interactive',
    wasapiExclusive: false,
    deviceChannelMaps: '',
    ...desktopBufferSettings()
  };
  return Object.entries(defaults).every(([key, fallback]) =>
    Object.is(left[key] ?? fallback, right[key] ?? fallback));
}

function canApplySilentInputWithoutReload(previousPreferences, nextPreferences) {
  return nextPreferences?.inputDeviceId === NO_AUDIO_INPUT_DEVICE_ID &&
    previousPreferences?.inputDeviceId !== NO_AUDIO_INPUT_DEVICE_ID &&
    audioPipelineConfigurationEqual(previousPreferences, nextPreferences);
}

function replaceValueOptions(select, values, selectedValue, labelForValue) {
  if (!select) return;
  select.innerHTML = '';
  const selectedValueString = String(selectedValue);
  values.forEach(value => {
    const optionValue = String(value);
    const option = document.createElement('option');
    option.value = optionValue;
    option.textContent = labelForValue(value);
    option.selected = optionValue === selectedValueString;
    select.appendChild(option);
  });
  select.value = values.some(value => String(value) === selectedValueString) ? selectedValueString : String(values[0] || '');
}

async function applyMidiDevicePreferences(preferences) {
  await window.app?.applyMidiInputPreference?.(preferences.midiInputDeviceKey);
  await window.app?.applyMidiOutputPreference?.(preferences.midiOutputDeviceKey);
}

/**
 * Show audio configuration dialog
 * @param {boolean} isElectron - Whether running in Electron environment
 * @param {Object} audioPreferences - Current audio preferences
 * @param {Function} callback - Callback function to be called when devices are selected
 */
export async function showAudioConfigDialog(isElectron, audioPreferences, callback) {
  try {
    audioPreferences = normalizeWebAudioPreferences(audioPreferences || {});

    // Get available audio devices
    const driverBridge = isElectron && window.electronAPI?.audioEngine;
    const platform = window.electronAPI?.platform;
    const nativeDriver = nativeDriverFor(platform);
    const windowsDrivers = driverBridge && platform === 'win32';
    let driver = driverBridge && isNativeDriver(audioPreferences.audioDriver, platform) ? audioPreferences.audioDriver : 'standard';
    const originalDriver = driver;
    const translate = key => window.uiManager?.t(key);
    const defaultDeviceLabel = translate('dialog.audioConfig.driver.defaultDevice');
    const queryNativeDevices = async selectedDriver => {
      const listing = await listDriverDevices(selectedDriver,defaultDeviceLabel);
      if (!listing.ok) throw new Error('Native audio device enumeration failed');
      return listing;
    };
    const nativeListing = driverBridge && (driver !== 'standard' || platform === 'linux' || platform === 'win32') ?
      queryNativeDevices(driver === 'standard' ? nativeDriver : driver).catch(error => {
        console.warn('Audio driver device enumeration failed:',error);
        return null;
      }) : null;
    const initialNative = driver !== 'standard' ? await nativeListing : null;
    const iosHost = isIOSHost();
    let iosRoutes = iosHost ? await getIOSBridge().request('audio.routes') : null;
    const devices = driver === 'standard' ? await getAudioDevices(isElectron, iosRoutes) : initialNative?.devices || [];
    
    // Group devices by kind
    let inputDevices = devices.filter(device => device.kind === 'audioinput');
    let outputDevices = devices.filter(device => device.kind === 'audiooutput');
    
    // Ensure we have at least one default device in each category
    if (inputDevices.length === 0) {
      inputDevices.push({ deviceId: 'default', kind: 'audioinput', label: 'Default Microphone' });
    }
    
    if (outputDevices.length === 0 && driver !== 'asio') {
      outputDevices.push({ deviceId: 'default', kind: 'audiooutput', label: 'Default Speaker' });
    }

    if (iosHost && !iosRoutes.inputCapable && audioPreferences.inputDeviceId &&
        !['default', NO_AUDIO_INPUT_DEVICE_ID].includes(audioPreferences.inputDeviceId) &&
        !inputDevices.some(item => item.deviceId === audioPreferences.inputDeviceId)) {
      inputDevices.push({ deviceId: audioPreferences.inputDeviceId, kind: 'audioinput',
        label: audioPreferences.inputDeviceLabel || translate('dialog.audioConfig.inputDevice') });
    }
    if (driver !== 'standard' && !initialNative) {
      // A failed query provides no evidence that a saved device disappeared.
      for (const [key,kind,options] of [['input','audioinput',inputDevices],['output','audiooutput',outputDevices]]) {
        const deviceId = audioPreferences[`${key}DeviceId`];
        if (deviceId && !['default',NO_AUDIO_INPUT_DEVICE_ID,SYSTEM_AUDIO_INPUT_DEVICE_ID,APP_AUDIO_INPUT_DEVICE_ID].includes(deviceId)) {
          options.push({deviceId,kind,label:audioPreferences[`${key}DeviceLabel`] ||
            translate(`dialog.audioConfig.${key}Device`)});
        }
      }
    }
    
    console.log('Available input devices:', inputDevices);
    console.log('Available output devices:', outputDevices);
    
    const outputSupport = getOutputDeviceSupport(isElectron);
    if (!outputSupport.supported && audioPreferences?.outputDeviceId && audioPreferences.outputDeviceId !== 'default') {
      audioPreferences = { ...audioPreferences, outputDeviceId: 'default', outputDeviceLabel: '' };
    }

    // Get current sample rate preference or default to 96000
    const currentSampleRate = audioPreferences?.sampleRate || 96000;
    const androidHost = isAndroidHost();
    const nativeAudio = androidHost ? await getAndroidBridge().request('snapshot.get') : null;
    if (nativeAudio) {
      // The running native engine decides what the dialog shows; Android favors stable playback by default.
      const nativeDeviceId = id => id > 0 ? String(id) : 'default';
      audioPreferences = {
        ...audioPreferences,
        inputDeviceId: nativeAudio.inputDeviceId < 0 ? NO_AUDIO_INPUT_DEVICE_ID : nativeDeviceId(nativeAudio.inputDeviceId),
        outputDeviceId: nativeDeviceId(nativeAudio.preferredOutputDeviceId),
        outputChannels: nativeAudio.channelCount,
        androidBufferBursts: bufferValue('androidBufferBursts', nativeAudio),
        midiOutputDeviceKey: nativeAudio.midiOutputDeviceKey ?? '',
        useInputWithPlayer: nativeAudio.useInputWithPlayer === true,
        gaplessPlayback: nativeAudio.gaplessPlayback !== false
      };
    }

    // Get translation function from UIManager
    if (!window.uiManager) {
      console.error('UIManager not available for translations');
      return;
    }
    const t = window.uiManager.t.bind(window.uiManager);
    // System Audio captures the Windows default output through the desktop app.
    const systemAudioOffered = isElectron && window.electronAPI?.platform === 'win32';
    const appAudio = driverBridge && platform === 'darwin' && driver === nativeDriver &&
      !window.audioManager?.failed && window.audioManager?.appAudio;
    const appAudioOption = {deviceId:APP_AUDIO_INPUT_DEVICE_ID,kind:'audioinput',label:t('dialog.audioConfig.appAudio.label')};
    const inputExtras = [
      {
        deviceId: NO_AUDIO_INPUT_DEVICE_ID,
        kind: 'audioinput',
        label: t('dialog.audioConfig.inputDevice.none')
      },
      ...(systemAudioOffered ? [{
        deviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID,
        kind: 'audioinput',
        label: t('dialog.audioConfig.inputDevice.systemAudio')
      }] : []),
    ];
    let unavailableOutput;
    const inputOptionsFor = (selectedDriver, outputDeviceId) => [...inputExtras,
      ...(appAudio && selectedDriver === nativeDriver ? [appAudioOption] : []),
      ...inputDevices.filter(device => inputAvailableWithOutput(device.deviceId, outputDeviceId)),
      // A disconnected ASIO driver keeps its input as well as its output.
      ...(selectedDriver === 'asio' && unavailableOutput?.deviceId === outputDeviceId
        ? [{ ...unavailableOutput, kind: 'audioinput', label: unavailableOutput.label || t('dialog.audioConfig.inputDevice') }] : [])];
    
    // Create dialog HTML
    const dialogHTML = `
      <div class="audio-config-dialog${androidHost || iosHost ? '' : ' audio-config-dialog-wide'}">
        <h2 id="audio-config-title">${t('dialog.audioConfig.title')}</h2>
        <div class="audio-config-content">
          <div class="audio-config-column">
            <div class="device-section">
              <label for="input-device">${t('dialog.audioConfig.inputDevice')}</label>
              <select id="input-device"></select>
              ${iosHost ? `<button type="button" class="header-button" id="ios-list-inputs">${t('dialog.audioConfig.listInputs')}</button>` : ''}
              ${appAudio ? `<div id="app-audio-picker" hidden>
                <label for="app-audio-target">${t('dialog.audioConfig.appAudio.target')}</label>
                <select id="app-audio-target"></select>
                <button type="button" class="header-button" id="app-audio-refresh">${t('dialog.audioConfig.appAudio.refresh')}</button>
                <button type="button" class="header-button" id="app-audio-stop" hidden></button>
                <div class="device-help" id="app-audio-help" role="status"></div>
              </div>` : ''}
              ${systemAudioOffered ? '<div class="device-help" id="input-device-help"></div>' : ''}
              ${driverBridge ? `<div id="input-channels-section" hidden>
                <div class="channel-map-current">
                  <button type="button" class="header-button" id="input-channels-button" aria-describedby="input-channels-summary">${t('dialog.audioConfig.channels.choose')}</button>
                  <span id="input-channels-summary"></span>
                </div>
                <div class="device-help" id="input-channels-help"></div>
              </div>` : ''}
              <div class="checkbox-container">
                <input type="checkbox" id="use-input-with-player" ${audioPreferences?.useInputWithPlayer ? 'checked' : ''}>
                <label for="use-input-with-player">${t('dialog.audioConfig.useInputWithPlayer')}</label>
              </div>
            </div>
            <div class="device-section">
              ${driverBridge || iosHost ? `<label for="audio-driver">${t('dialog.audioConfig.driver')}</label>
              <select id="audio-driver"></select>` : ''}
              <label for="output-device">${t('dialog.audioConfig.outputDevice')}</label>
              <select id="output-device"></select>
              ${iosHost ? `<button type="button" class="header-button" id="ios-output-route">${t('dialog.audioConfig.outputDevice.showSystemRoutes')}</button>` : ''}
              <div class="device-help" id="output-device-support-message"></div>
              ${windowsDrivers ? `<div id="asio-section" hidden>
                <button type="button" class="header-button" id="asio-control-panel">${t('dialog.audioConfig.driver.asioControlPanel')}</button>
                <img id="asio-logo" src="out/native/audio-engine/win32-x64/asio-compatible-logo.png" alt="${ASIO_TRADEMARK}">
                <div class="device-help" id="asio-trademark" hidden>ASIO®<br>${ASIO_TRADEMARK}</div>
              </div>
              <div id="wasapi-exclusive-section" hidden>
                <div class="checkbox-container">
                  <input type="checkbox" id="wasapi-exclusive" aria-describedby="wasapi-exclusive-help" ${audioPreferences.wasapiExclusive ? 'checked' : ''}>
                  <label for="wasapi-exclusive">${t('dialog.audioConfig.driver.exclusiveMode')}</label>
                </div>
                <div class="device-help" id="wasapi-exclusive-help">${t('dialog.audioConfig.driver.exclusiveHelp')}</div>
              </div>` : ''}
            </div>
            <div class="device-section">
              <label for="output-channels">${t('dialog.audioConfig.outputChannels')}</label>
              <select id="output-channels"></select>
              ${driverBridge ? `<div id="output-channels-section" hidden>
                <div class="channel-map-current">
                  <button type="button" class="header-button" id="output-channels-button" aria-describedby="output-channels-summary">${t('dialog.audioConfig.channels.choose')}</button>
                  <span id="output-channels-summary"></span>
                </div>
                <div class="device-help" id="output-channels-help"></div>
              </div>` : ''}
              ${iosHost ? '<div class="device-help" id="ios-channel-status"></div>' : ''}
              ${!androidHost ? `<div class="checkbox-container checkbox-row">
                <input type="checkbox" id="use-wasm-dsp" ${audioPreferences?.useWasmDsp !== false ? 'checked' : ''}>
                <label for="use-wasm-dsp">${t('dialog.audioConfig.useWasmDsp')}</label>
              </div>` : ''}
              <div class="checkbox-container">
                <input type="checkbox" id="gapless-playback" ${audioPreferences?.gaplessPlayback !== false ? 'checked' : ''}>
                <label for="gapless-playback">${t('dialog.audioConfig.gaplessPlayback')}</label>
              </div>
            </div>
            <div class="device-section">
              <label for="sample-rate">${t('dialog.audioConfig.sampleRate')}</label>
              <select id="sample-rate"></select>
            </div>
            ${driverBridge ? `<div class="device-section" id="resampling-quality-section" hidden>
              <label for="resampling-quality">${t('dialog.audioConfig.resamplingQuality')}</label>
              <select id="resampling-quality" aria-describedby="resampling-quality-help"></select>
              <div class="device-help" id="resampling-quality-help">${t('dialog.audioConfig.resamplingQuality.help')}</div>
            </div>` : ''}
            <div class="device-section" id="latency-section">
              <label for="latency">${t('dialog.audioConfig.latency')}</label>
              <select id="latency"></select>
            </div>
            ${driverBridge || androidHost || iosHost ? `<div class="device-section" id="native-buffer-section" hidden>
              <label for="native-buffer-size" id="native-buffer-label"></label>
              <select id="native-buffer-size"></select>
              <div id="native-buffer-periods-section" hidden>
                <label for="native-buffer-periods">${t('dialog.audioConfig.buffer.periods')}</label>
                <select id="native-buffer-periods"></select>
              </div>
              <div class="device-help">${t('dialog.audioConfig.buffer.help')}</div>
              <div class="device-help" id="native-buffer-active"></div>
              <button type="button" id="reset-native-buffer" class="header-button">${t('dialog.audioConfig.buffer.reset')}</button>
            </div>` : ''}
          </div>
          <div class="audio-config-column">
            <div class="device-section">
              <label for="midi-input-device">${t('dialog.audioConfig.midiInput')}</label>
              <select id="midi-input-device"></select>
              <label for="midi-output-device">${t('dialog.audioConfig.midiOutput')}</label>
              <select id="midi-output-device"></select>
              <button type="button" id="refresh-midi-devices" class="header-button">${t('dialog.audioConfig.midiDevices.refresh')}</button>
              <div class="device-help" id="midi-device-help"></div>
            </div>
            <div class="device-section">
              <label for="replay-gain-mode">${t('dialog.audioConfig.replayGain')}</label>
              <select id="replay-gain-mode"></select>
              <label for="replay-gain-source">${t('dialog.audioConfig.replayGainSource')}</label>
              <select id="replay-gain-source"></select>
              <label for="replay-gain-target">${t('dialog.audioConfig.replayGainTarget')} <output id="replay-gain-target-value" aria-live="polite"></output></label>
              <select id="replay-gain-target"></select>
              <label for="replay-gain-preamp">${t('dialog.audioConfig.replayGainPreamp')}</label>
              <input type="number" id="replay-gain-preamp" min="-15" max="15" step="0.5" value="${audioPreferences.replayGainPreampDb}">
              <label for="replay-gain-coverage">${t('dialog.audioConfig.replayGainAutoCoverage')}</label>
              <input type="number" id="replay-gain-coverage" min="1" max="100" step="1" value="${audioPreferences.replayGainAutoCoverage}">
              <div class="checkbox-container">
                <input type="checkbox" id="replay-gain-prevent-clipping" ${audioPreferences.replayGainPreventClipping ? 'checked' : ''}>
                <label for="replay-gain-prevent-clipping">${t('dialog.audioConfig.replayGainPreventClipping')}</label>
              </div>
              <label for="replay-gain-ceiling">${t('dialog.audioConfig.replayGainPeakCeiling')}</label>
              <input type="number" id="replay-gain-ceiling" min="-15" max="0" step="0.5" value="${audioPreferences.replayGainPeakCeilingDb}">
              ${androidHost ? '' : `<div class="checkbox-container">
                <input type="checkbox" id="replay-gain-analyze-before-play" ${audioPreferences.replayGainAnalyzeBeforePlay ? 'checked' : ''}>
                <label for="replay-gain-analyze-before-play">${t('dialog.audioConfig.replayGainAnalyzeBeforePlay')}</label>
              </div>`}
              <label for="replay-gain-tag-target">${t('dialog.audioConfig.replayGainTagTarget')}</label>
              <input type="number" id="replay-gain-tag-target" min="-60" max="0" step="0.1" value="${audioPreferences.replayGainTagTargetLufs}">
            </div>
          </div>
        </div>
        <div class="dialog-buttons">
          <button id="cancel-button">${t('dialog.audioConfig.cancel')}</button>
          <button id="apply-button" disabled>${t('dialog.audioConfig.apply')}</button>
        </div>
      </div>
    `;
    
    // Create dialog element
    const dialogElement = document.createElement('div');
    dialogElement.className = 'modal-overlay';
    dialogElement.setAttribute('role', 'dialog');
    dialogElement.setAttribute('aria-modal', 'true');
    dialogElement.setAttribute('aria-labelledby', 'audio-config-title');
    const mobileMenuButton = document.activeElement?.matches?.('.mobile-menu-button') ? document.activeElement : null;
    dialogElement.innerHTML = dialogHTML;
    document.body.appendChild(dialogElement);
    
    // Add dialog styles
    const styleElement = document.createElement('style');
    styleElement.textContent = `
      .modal-overlay {
        position: fixed;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background-color: var(--et-scrim);
        display: flex;
        justify-content: center;
        align-items: center;
        z-index: 1000;
      }
      .audio-config-dialog {
        background-color: var(--et-surface-5);
        border-radius: 8px;
        padding: 20px;
        width: 440px;
        max-width: calc(100% - 32px);
        max-height: calc(100% - 32px);
        box-sizing: border-box;
        overflow: auto;
        display: flex;
        flex-direction: column;
        color: var(--et-text-primary);
      }
      .audio-config-dialog h2 {
        margin: 0 0 16px;
      }
      .audio-config-content {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        min-height: 0;
        overflow: auto;
        border-top: 1px solid var(--et-surface-20);
        padding: 16px 4px;
      }
      @media (min-width: 701px) {
        body:not(.layout-mobile) .audio-config-dialog-wide {
          width: 760px;
        }
        body:not(.layout-mobile) .audio-config-dialog-wide .audio-config-content {
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 24px;
        }
        body:not(.layout-mobile) .audio-config-column + .audio-config-column {
          border-inline-start: 1px solid var(--et-surface-20);
          padding-inline-start: 24px;
        }
      }
      .audio-config-dialog .device-section {
        margin-bottom: 15px;
        overflow-wrap: anywhere;
      }
      .audio-config-column:last-child .device-section:last-child {
        margin-bottom: 0;
      }
      .audio-config-dialog .device-section label {
        display: block;
        margin-bottom: 5px;
      }
      .audio-config-dialog .device-section select + label {
        margin-top: 10px;
      }
      .audio-config-dialog .device-section :is(select, input[type="number"]) {
        width: 100%;
        height: auto;
        min-height: max(35px, var(--et-form-control-height));
        box-sizing: border-box;
        padding: 8px;
        background-color: var(--et-surface-13);
        color: var(--et-text-primary);
        border: 1px solid var(--et-surface-20);
        border-radius: 4px;
      }
      .audio-config-dialog #refresh-midi-devices {
        box-sizing: border-box;
        min-height: max(35px, var(--et-form-control-height));
        margin-top: 8px;
        max-width: 100%;
        padding: 4px 10px;
        white-space: normal;
      }
      .audio-config-dialog :is(#reset-native-buffer, #native-buffer-periods-section) {
        margin-top: 8px;
      }
      .audio-config-dialog .device-help {
        color: var(--et-surface-74);
        font-size: 12px;
        line-height: 1.35;
        margin-top: 6px;
        white-space: pre-line;
      }
      .audio-config-dialog #asio-section:not([hidden]) {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        margin-top: 8px;
      }
      .audio-config-dialog #asio-control-panel {
        flex: none;
      }
      .audio-config-dialog #asio-logo {
        height: 96px;
        width: auto;
      }
      .audio-config-dialog .channel-map-current {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px 12px;
        margin-top: 8px;
      }
      .audio-config-dialog .channel-map-row {
        display: grid;
        grid-template-columns: 4em minmax(0, 1fr);
        align-items: center;
        margin-bottom: 8px;
      }
      .audio-config-dialog .channel-map-row label {
        margin-bottom: 0;
      }
      .audio-config-dialog .device-help:empty {
        display: none;
      }
      .audio-config-dialog .checkbox-container {
        margin-top: 8px;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .audio-config-dialog .checkbox-container input {
        flex-shrink: 0;
      }
      .audio-config-dialog .checkbox-container label {
        margin-bottom: 0;
      }
      .audio-config-dialog .dialog-buttons {
        flex-shrink: 0;
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 10px;
        padding-top: 16px;
        border-top: 1px solid var(--et-surface-20);
      }
      .audio-config-dialog .dialog-buttons button {
        padding: 8px 16px;
        border: none;
        border-radius: 4px;
        cursor: pointer;
      }
      .audio-config-dialog .dialog-buttons button:disabled {
        opacity: 0.5;
        cursor: default;
      }
    `;
    document.head.appendChild(styleElement);
    
    // Add event listeners
    const cancelButton = document.getElementById('cancel-button');
    const applyButton = document.getElementById('apply-button');
    const inputSelect = document.getElementById('input-device');
    const outputSelect = document.getElementById('output-device');

    const resolveOutput = (next, preferences) => {
      unavailableOutput = null;
      const { outputDeviceId: id, outputDeviceLabel: label } = preferences;
      if (!id || id === 'default') return selectDriverDevice(outputDevices, 'default');
      const matchByName = next === 'standard' || next === 'wasapi';
      const match = matchByName ? findPreferredOutputDevice(outputDevices, preferences)
        : outputDevices.find(device => device.deviceId === id);
      if (match) return match.deviceId;
      if (next !== driver) return selectDriverDevice(outputDevices, id, matchByName ? '' : label);
      // Applying other settings while this device is disconnected must keep the selection.
      unavailableOutput = { deviceId: id, kind: 'audiooutput', label };
      return id;
    };
    const selectedOutput = isElectron ? resolveOutput(driver, audioPreferences) : audioPreferences.outputDeviceId || 'default';
    const renderOutputOptions = selected => replaceOptions(outputSelect, unavailableOutput ? [...outputDevices, {
      ...unavailableOutput, label: unavailableOutput.label || t('dialog.audioConfig.outputDevice')
    }] : outputDevices, selected);
    renderOutputOptions(selectedOutput);
    let inputDeviceOptions = inputOptionsFor(driver, outputSelect.value);
    replaceOptions(
      inputSelect,
      inputDeviceOptions,
      getSelectedInputDeviceId(inputDeviceOptions, audioPreferences?.inputDeviceId || 'default', inputDevices)
    );
    outputSelect.addEventListener('change', () => {
      if (driver !== 'asio') return;
      inputDeviceOptions = inputOptionsFor(driver, outputSelect.value);
      replaceOptions(inputSelect, inputDeviceOptions, inputFollowingOutput(inputSelect.value, outputSelect.value));
    });
    let detachIOSRoutes;
    if (iosHost) {
      const bridge = getIOSBridge();
      document.getElementById('ios-output-route').addEventListener('click', () => {
        void bridge.request('audio.showRoutes').catch(error => {
          console.warn('The iOS audio output picker could not open:', error);
          window.uiManager?.setError?.('error.audioOutputRoutePickerFailed', true);
        });
      });
      const refreshInputs = inputs => {
        inputDevices = [{ deviceId: 'default', label: defaultDeviceLabel, kind: 'audioinput' },
          ...inputs.map(device => ({ deviceId: device.id, label: device.label, kind: 'audioinput' }))];
        inputDeviceOptions = inputOptionsFor(driver, outputSelect.value);
        replaceOptions(inputSelect, inputDeviceOptions,
          getSelectedInputDeviceId(inputDeviceOptions, inputSelect.value, inputDevices));
      };
      const listInputs = document.getElementById('ios-list-inputs');
      listInputs.addEventListener('click', async () => {
        listInputs.disabled = true;
        try { refreshInputs((await bridge.request('audio.listInputs')).inputs); }
        catch (error) {
          console.warn('iOS input enumeration failed:', error);
          window.uiManager?.setError?.('error.audioInputUnavailable', true);
        } finally { listInputs.disabled = false; }
      });
      detachIOSRoutes = bridge.on('audio.routeChanged', routes => {
        iosRoutes = routes;
        outputSelect.children[0].textContent = routes.outputs.map(device => device.label).join(', ') || defaultDeviceLabel;
        if (routes.inputCapable) refreshInputs(routes.inputs);
        updateChannelOptions(Number(channelSelect.value));
        updateBufferControls();
      });
    }
    const appPicker = appAudio ? bindAppAudioPicker({input:inputSelect, output:outputSelect,
      manager:window.audioManager,t,replaceOptions}) : null;
    const channelSelect = document.getElementById('output-channels');
    const currentAudio = window.audioManager;
    const channelChoices = [2, 4, 6, 8, 10, 12, 14, 16];
    if (androidHost && Number.isInteger(nativeAudio?.channelCount) && nativeAudio.channelCount > 2 &&
      nativeAudio.channelCount < 16 && !channelChoices.includes(nativeAudio.channelCount)) {
      channelChoices.push(nativeAudio.channelCount);
      channelChoices.sort((a, b) => a - b);
    }
    let outputChannelsChanged = false;
    const updateChannelOptions = requested => {
      const selectedDevice = outputDevices.find(device => device.deviceId === outputSelect.value);
      const elementOnly = !isElectron && !androidHost && !iosHost && !outputSupport.hasAudioContextSink &&
        outputSupport.hasElementSink && outputSelect.value !== 'default';
      const currentOutput = currentAudio?.ioManager?.currentOutputDeviceId || audioPreferences?.outputDeviceId || 'default';
      const maximum = iosRoutes?.maximumOutputChannels ?? selectedDevice?.channels ??
        selectedDevice?.channelCounts?.at(-1) ??
        (elementOnly ? 2 : driver === 'standard' && driver === originalDriver && outputSelect.value === currentOutput
          ? currentAudio?.ioManager?.getPhysicalOutputChannelCapacity?.(currentOutput) ??
            currentAudio?.audioContext?.destination?.maxChannelCount : undefined);
      replaceValueOptions(channelSelect, channelChoices, requested,
        value => {
          const label = value === 2 ? t('dialog.audioConfig.outputChannels.stereoDefault') : String(value);
          return maximum > 0 && value > maximum ? `${label} (> ${maximum} ch)` : label;
        });
      if (iosHost) {
        document.getElementById('ios-channel-status').textContent = maximum > 0
          ? t('dialog.audioConfig.routeChannels', { current: iosRoutes.outputChannels, max: maximum }) : '';
      }
    };
    updateChannelOptions(nativeAudio?.channelCount || audioPreferences?.outputChannels || 2);
    if (androidHost) {
      channelSelect.addEventListener('change', () => { outputChannelsChanged = true; });
    }
    outputSelect.addEventListener('change', () => updateChannelOptions(Number(channelSelect.value)));
    const defaultRate = iosHost ? IOS_DEFAULT_SAMPLE_RATE : androidHost ? 48000 : 96000;
    replaceValueOptions(
      document.getElementById('sample-rate'),
      nativeAudio ? nativeAudio.supportedSampleRates ?? [nativeAudio.sampleRate] : [44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000],
      nativeAudio?.sampleRate || currentSampleRate,
      value => ({
        44100: '44.1 kHz',
        48000: defaultRate === 48000 ? t('dialog.audioConfig.sampleRate.default', { rate: '48' }) : '48 kHz',
        88200: '88.2 kHz',
        96000: defaultRate === 48000 ? '96 kHz' : t('dialog.audioConfig.sampleRate.default', { rate: '96' }),
        176400: '176.4 kHz',
        192000: '192 kHz',
        352800: '352.8 kHz',
        384000: '384 kHz'
      })[value] ?? `${value / 1000} kHz`
    );
    replaceValueOptions(
      document.getElementById('latency'),
      ['interactive', 'balanced', 'playback'],
      audioPreferences.latencyHint || 'interactive',
      value => ({
        interactive: t('dialog.audioConfig.latency.low'),
        balanced: t('dialog.audioConfig.latency.mid'),
        playback: t('dialog.audioConfig.latency.high')
      })[value]
    );
    let backend = initialNative?.backend;
    const bufferDraft = { ...audioPreferences, ...(iosHost && { iosBufferMs: iosRoutes.preferredBufferMs }) };
    const bufferSection = document.getElementById('native-buffer-section');
    const bufferSelect = document.getElementById('native-buffer-size');
    const periodsSelect = document.getElementById('native-buffer-periods');
    const exclusiveSection = document.getElementById('wasapi-exclusive-section');
    const exclusiveCheckbox = document.getElementById('wasapi-exclusive');
    const asioLogo = document.getElementById('asio-logo');
    // Builds without the ASIO SDK do not include the logo.
    asioLogo?.addEventListener('error', () => {
      asioLogo.hidden = true;
      document.getElementById('asio-trademark').hidden = false;
    });
    const asioSection = document.getElementById('asio-section');
    const controlPanelButton = document.getElementById('asio-control-panel');
    const resamplingQualitySection = document.getElementById('resampling-quality-section');
    const resamplingQualitySelect = document.getElementById('resampling-quality');
    replaceValueOptions(resamplingQualitySelect, ['standard', 'high', 'veryHigh', 'maximum'],
      audioPreferences.resamplingQuality, value => t('dialog.audioConfig.resamplingQuality.' + value));
    const bufferFields = () => nativeBufferFields(iosHost ? 'ios' : androidHost ? 'android' : platform, backend);
    const exclusiveAvailable = () => driver === 'wasapi';
    const resamplingAvailable = () => driver !== 'standard';
    const updateBufferControls = () => {
      const native = iosHost || androidHost || driver !== 'standard';
      const currentOutput = androidHost ? audioPreferences.outputDeviceId : window.audioManager?.openSettings?.outputDeviceId;
      const sameOutput = !window.audioManager?.failed && driver === originalDriver && outputSelect.value === currentOutput;
      document.getElementById('latency-section').hidden = native;
      if (exclusiveSection) exclusiveSection.hidden = !exclusiveAvailable();
      if (resamplingQualitySection) resamplingQualitySection.hidden = !resamplingAvailable();
      if (asioSection) asioSection.hidden = driver !== 'asio';
      if (controlPanelButton) controlPanelButton.disabled = !sameOutput;
      if (!bufferSection) return;
      const [size, periods] = bufferFields();
      bufferSection.hidden = !native || !size;
      if (bufferSection.hidden) return;
      document.getElementById('native-buffer-label').textContent = t('dialog.audioConfig.buffer.' + nativeBufferControls[size].label);
      document.getElementById('native-buffer-periods-section').hidden = !periods;
      const session = window.audioManager?.session;
      const rate = iosHost ? iosRoutes.sampleRate : sameOutput && (androidHost ? nativeAudio?.deviceSampleRate : session?.deviceRate);
      const frames = iosHost ? Math.round(iosRoutes.bufferDuration * rate) : androidHost ? nativeAudio?.outputBufferFrames : session?.outputBufferFrames;
      document.getElementById('native-buffer-active').textContent = rate > 0 && frames > 0
        ? t('dialog.audioConfig.buffer.active', { frames, ms: (frames * 1000 / rate).toFixed(2) }) : '';
      for (const [key, select] of [[size, bufferSelect], [periods, periodsSelect]]) {
        if (!key) continue;
        replaceValueOptions(select, nativeBufferControls[key].values, bufferValue(key, bufferDraft), value => {
          if (key === 'iosBufferMs' && value === 0) return defaultDeviceLabel;
          if (key === 'androidBufferBursts' && value <= 0)
            return t(value === 0 ? 'dialog.audioConfig.buffer.adaptive' : 'dialog.audioConfig.buffer.system');
          const count = key.endsWith('Frames') ? value : key === 'androidBufferBursts' ? value * nativeAudio?.outputBurstFrames : 0;
          return rate > 0 && count > 0 ? `${value} (${(count * 1000 / rate).toFixed(2)} ms)` : String(value);
        });
      }
    };
    const selectedBufferSettings = () => Object.fromEntries(bufferFields().map((key, index) =>
      [key, Number((index ? periodsSelect : bufferSelect).value)]));
    if (bufferSection) {
      for (const select of [bufferSelect, periodsSelect])
        select.addEventListener('change', () => Object.assign(bufferDraft, selectedBufferSettings()));
      document.getElementById('reset-native-buffer').addEventListener('click', () => {
        for (const key of bufferFields()) bufferDraft[key] = nativeBufferControls[key].initial;
        updateBufferControls();
      });
      outputSelect.addEventListener('change', updateBufferControls);
    }
    controlPanelButton?.addEventListener('click', () => window.audioManager.send({ type: 'asioControlPanel', open: true }));
    updateBufferControls();
    let channelMapDraft = audioPreferences;
    const channelTargets = {
      input: {select:inputSelect, rows:physical => Math.min(physical?.count ?? 0, 16)},
      output: {select:outputSelect, rows:physical => Math.min(physical?.count ?? Infinity, Number(channelSelect.value))}
    };
    // Only the device in use reports its channels, so other drivers are never loaded for this.
    const channelTarget = direction => {
      const {select, rows} = channelTargets[direction];
      const manager = window.audioManager, deviceId = select.value;
      const inUse = driver === originalDriver && deviceId !== 'default' &&
        manager?.openSettings?.[direction + 'DeviceId'] === deviceId;
      const reported = inUse ? manager[direction === 'input' ? 'physicalInputs' : 'physicalOutputs'] : undefined;
      const physical = reported?.count > 0 ? reported : undefined;
      const map = channelMapFor(channelMapDraft, direction, deviceId);
      return {deviceId, physical, map, rows:direction === 'input' && !physical ? map?.length ?? 0 : rows(physical)};
    };
    const updateChannelMapControls = () => {
      if (!driverBridge) return;
      for (const direction of ['input', 'output']) {
        const {deviceId, physical, map, rows} = channelTarget(direction);
        document.getElementById(direction + '-channels-section').hidden = driver === 'standard' ||
          direction === 'input' && [NO_AUDIO_INPUT_DEVICE_ID, SYSTEM_AUDIO_INPUT_DEVICE_ID, APP_AUDIO_INPUT_DEVICE_ID].includes(deviceId);
        document.getElementById(direction + '-channels-button').disabled = !physical;
        document.getElementById(direction + '-channels-summary').textContent = channelMapSummary({direction, map, rows, t});
        document.getElementById(direction + '-channels-help').textContent = physical ? '' : t('dialog.audioConfig.channels.applyFirst');
      }
    };
    if (driverBridge) {
      for (const direction of ['input', 'output']) {
        document.getElementById(direction + '-channels-button').addEventListener('click', async () => {
          const {deviceId, physical, map, rows} = channelTarget(direction);
          const result = await openChannelMapDialog({direction, physical, rows, map, t,
            appAudioNeedsFirstOutputs:direction === 'output' && !!appAudio});
          if (!result || dialogClosed) return;
          channelMapDraft = withChannelMap(channelMapDraft, direction, deviceId, result.map);
          updateChannelMapControls();
        });
      }
      for (const select of [inputSelect, outputSelect, channelSelect]) select.addEventListener('change', updateChannelMapControls);
      updateChannelMapControls();
    }
    {
      const replayGainModeSelect = document.getElementById('replay-gain-mode');
      replaceValueOptions(
        replayGainModeSelect,
        ['off', 'track', 'album'],
        audioPreferences.replayGainMode,
        value => t(`dialog.audioConfig.replayGain.${value}`)
      );
      const source = document.getElementById('replay-gain-source');
      replaceValueOptions(source, ['library', 'tags'], audioPreferences.replayGainSource,
        value => t(`dialog.audioConfig.replayGainSource.${value}`));
      const analyzeBeforePlay = document.getElementById('replay-gain-analyze-before-play');
      const target = document.getElementById('replay-gain-target');
      const coverage = document.getElementById('replay-gain-coverage');
      const clipping = document.getElementById('replay-gain-prevent-clipping');
      const ceiling = document.getElementById('replay-gain-ceiling');
      const targetValue = document.getElementById('replay-gain-target-value');
      replaceValueOptions(target, ['manual', 'auto'], audioPreferences.replayGainTarget,
        value => t(`dialog.audioConfig.replayGainTarget.${value}`));
      let previewVersion = 0;
      const updateReplayGainControls = async () => {
        const version = ++previewVersion;
        const disabled = replayGainModeSelect.value === 'off';
        const auto = target.value === 'auto';
        source.disabled = disabled;
        if (analyzeBeforePlay) analyzeBeforePlay.disabled = disabled;
        target.disabled = disabled;
        document.getElementById('replay-gain-preamp').disabled = disabled || auto;
        coverage.disabled = disabled || !auto;
        clipping.disabled = disabled;
        ceiling.disabled = disabled || (!auto && !clipping.checked);
        targetValue.textContent = '';
        if (!disabled && auto) {
          try {
            const prefs = normalizeWebAudioPreferences({
              replayGainAutoCoverage: parseFloat(coverage.value),
              replayGainPeakCeilingDb: parseFloat(ceiling.value)
            });
            const client = await getLoudnessClient();
            const stats = await client?.getLoudnessStats({ coverage: prefs.replayGainAutoCoverage });
            if (version === previewVersion) {
              const level = computeAutoTarget({ mode: replayGainModeSelect.value, peakCeilingDb: prefs.replayGainPeakCeilingDb }, stats);
              targetValue.textContent = `${level.toFixed(1)} LUFS`;
            }
          } catch (error) {
            console.warn('Unable to preview the automatic loudness target:', error);
          }
        }
      };
      for (const control of [replayGainModeSelect, target, clipping, coverage, ceiling]) {
        control.addEventListener('change', updateReplayGainControls);
      }
      void updateReplayGainControls();
    }

    const supportMessage = document.getElementById('output-device-support-message');
    if (!outputSupport.supported) {
      outputSelect.disabled = true;
      outputSelect.value = 'default';
      supportMessage.textContent = outputSupport.reasonKey ? t(outputSupport.reasonKey) : '';
    }
    let wasapiListingFailed = driver === 'wasapi' && !initialNative;
    let updateSystemAudioAvailability = () => {};
    if (systemAudioOffered) {
      const inputHelp = document.getElementById('input-device-help');
      // Capturing the output EffeTune plays through would mute it, so the
      // option stays unavailable until another output device is selected.
      updateSystemAudioAvailability = () => {
        const systemAudioOption = Array.from(inputSelect.children)
          .find(option => option.value === SYSTEM_AUDIO_INPUT_DEVICE_ID);
        const outputDeviceId = outputSelect.disabled ? 'default' : outputSelect.value;
        const { allowed, reason } = driver === 'asio' ? { allowed: true }
          : wasapiListingFailed ? { allowed: false, reason: 'output-device-unknown' }
          : evaluateSystemAudioGuard(outputDeviceId, outputDevices);
        systemAudioOption.disabled = !allowed;
        inputHelp.textContent = allowed ? '' : t(reason === 'output-device-unknown'
          ? 'dialog.audioConfig.inputDevice.systemAudioOutputUnknown'
          : 'dialog.audioConfig.inputDevice.systemAudioUnavailable');
        if (!allowed && inputSelect.value === SYSTEM_AUDIO_INPUT_DEVICE_ID) {
          inputSelect.value = NO_AUDIO_INPUT_DEVICE_ID;
        }
      };
      outputSelect.addEventListener('change', updateSystemAudioAvailability);
      updateSystemAudioAvailability();
    }

    let dialogClosed = false;
    let applyInProgress = true;
    let loadingDriver = false, refreshRevision = 0;
    // ASIO has no default output to save when no driver is installed.
    const outputMissing = () => driver === 'asio' && !outputDevices.length && !unavailableOutput;
    const driverSelect = driverBridge && document.getElementById('audio-driver');
    const iosDriverSelect = iosHost && document.getElementById('audio-driver');
    const useWasmDspCheckbox = document.getElementById('use-wasm-dsp');
    const updateWasmDspAvailability = selectedDriver => {
      if (useWasmDspCheckbox) useWasmDspCheckbox.disabled = selectedDriver !== 'standard';
    };
    updateWasmDspAvailability(iosHost ? iosAudioDriver(audioPreferences) : driver);
    // Windows reports ASIO only when a usable driver is installed.
    let asioOffered = driver === 'asio';
    const renderDriverOptions = (listing, selected = driverSelect.value) => {
      asioOffered ||= !!listing?.backends?.includes('asio');
      replaceValueOptions(driverSelect, ['standard', nativeDriver, ...(asioOffered ? ['asio'] : [])], selected,
        value => value === 'standard' ? t('dialog.audioConfig.driver.standard')
          : driverName(platform, windowsDrivers ? value : listing?.backend));
    };
    if (iosDriverSelect) {
      replaceValueOptions(iosDriverSelect, ['coreaudio', 'standard'], iosAudioDriver(audioPreferences),
        value => value === 'standard' ? t('dialog.audioConfig.driver.standard') : driverName('darwin'));
      iosDriverSelect.addEventListener('change', () => updateWasmDspAvailability(iosDriverSelect.value));
    }
    if (driverSelect) {
      renderDriverOptions(initialNative, driver);
      if (driver === 'standard' && nativeListing) void nativeListing.then(listing => {
        if (!dialogClosed && listing) renderDriverOptions(listing);
      });
    }
    const outputById = id => outputDevices.find(d => d.deviceId === id) ||
      (unavailableOutput?.deviceId === id ? unavailableOutput : null);
    const selectedDevices = () => ({
      inputDeviceId: inputSelect.value, outputDeviceId: outputSelect.value,
      inputDeviceLabel: inputDeviceOptions.find(d => d.deviceId === inputSelect.value)?.label || '',
      outputDeviceLabel: outputById(outputSelect.value)?.label || ''
    });
    const refreshDevices = async () => {
      if (!driverSelect) return;
      const revision = ++refreshRevision, next = driverSelect.value;
      updateWasmDspAvailability(next);
      const previous = selectedDevices();
      loadingDriver = true;
      applyButton.disabled = true;
      try {
        const listing = next === 'standard' ? { devices: await getAudioDevices(isElectron) } :
          await queryNativeDevices(next);
        if (dialogClosed || revision !== refreshRevision) return;
        if (listing.backend) renderDriverOptions(listing);
        inputDevices = listing.devices.filter(device => device.kind === 'audioinput');
        outputDevices = listing.devices.filter(device => device.kind === 'audiooutput');
        const selectedOutputId = resolveOutput(next, previous);
        inputDeviceOptions = inputOptionsFor(next, selectedOutputId);
        let selectedInputId = selectDriverDevice(inputDeviceOptions,
          inputFollowingOutput(previous.inputDeviceId, selectedOutputId), previous.inputDeviceLabel);
        if (previous.inputDeviceId === APP_AUDIO_INPUT_DEVICE_ID &&
            !inputDeviceOptions.some(device => device.deviceId === APP_AUDIO_INPUT_DEVICE_ID))
          selectedInputId = NO_AUDIO_INPUT_DEVICE_ID;
        replaceOptions(inputSelect, inputDeviceOptions, selectedInputId);
        renderOutputOptions(selectedOutputId);
        driver = next;
        wasapiListingFailed = false;
        updateChannelOptions(Number(channelSelect.value));
        backend = listing.backend;
        updateBufferControls();
        updateChannelMapControls();
        updateSystemAudioAvailability();
        void appPicker?.load();
      } catch (error) {
        console.warn('Audio driver device enumeration failed:',error);
        if (dialogClosed || revision !== refreshRevision) return;
        driverSelect.value = driver;
        if (next === driver && driver === 'wasapi') {
          wasapiListingFailed = true;
          updateSystemAudioAvailability();
        }
        updateWasmDspAvailability(driver);
      } finally {
        if (revision === refreshRevision) {
          loadingDriver = false;
          applyButton.disabled = applyInProgress || outputMissing();
        }
      }
    };
    driverSelect?.addEventListener?.('change', refreshDevices);
    if (driverSelect) navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);
    let cleanupMidiSettings;
    cancelButton.addEventListener('click', closeDialog);
    document.addEventListener('keydown', handleKeydown);
    applyButton.addEventListener('click', applyPreferences);
    inputSelect.focus();
    try {
      let midiManager;
      try {
        midiManager = await window.app?.ensureMidiControllerManager?.();
      } catch (error) {
        console.warn('MIDI device initialization failed:', error);
      }
      if (dialogClosed) return;
      cleanupMidiSettings = bindMidiDeviceSettings({
        manager: midiManager,
        inputSelect: document.getElementById('midi-input-device'),
        outputSelect: document.getElementById('midi-output-device'),
        refreshButton: document.getElementById('refresh-midi-devices'),
        status: document.getElementById('midi-device-help'),
        selectedInputKey: audioPreferences.midiInputDeviceKey || '',
        selectedOutputKey: audioPreferences.midiOutputDeviceKey || '', t
      });
    } finally {
      applyInProgress = false;
      applyButton.disabled = loadingDriver || outputMissing();
    }
    function closeDialog() {
      detachIOSRoutes?.();
      if (dialogClosed) return;
      dialogClosed = true;
      appPicker?.close();
      if (driverSelect) navigator.mediaDevices?.removeEventListener?.('devicechange', refreshDevices);
      cleanupMidiSettings?.();
      if (dialogElement.parentNode) {
        dialogElement.parentNode.removeChild(dialogElement);
      }
      if (styleElement.parentNode) {
        styleElement.parentNode.removeChild(styleElement);
      }
      document.removeEventListener('keydown', handleKeydown);
      (mobileMenuButton || document.getElementById('settingsMenuButton'))?.focus();
    }

    function handleKeydown(e) {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        if (!cancelButton.disabled) closeDialog();
        return;
      }
      const targetTagName = e.target?.tagName?.toUpperCase();
      if (e.key === 'Enter' && !e.isComposing &&
          !e.altKey && !e.ctrlKey && !e.metaKey &&
          !e.target?.isContentEditable &&
          !['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(targetTagName)) {
        e.preventDefault();
        void applyPreferences();
      }
    }

    // Cancel and keyboard handlers also remain available during MIDI setup.
    
    // Apply button
    async function applyPreferences() {
      if (dialogClosed || applyInProgress || loadingDriver || outputMissing()) return;
      applyInProgress = true;
      applyButton.disabled = true;
      cancelButton.disabled = true;
      try {
      // Get selected values
      const inputDeviceSelect = document.getElementById('input-device');
      const outputDeviceSelect = document.getElementById('output-device');
      const sampleRateSelect = document.getElementById('sample-rate');
      const useInputWithPlayerCheckbox = document.getElementById('use-input-with-player');
      const outputChannelsSelect = document.getElementById('output-channels');
      const gaplessPlaybackCheckbox = document.getElementById('gapless-playback');
      const latencySelect = document.getElementById('latency');
      
      const inputDevice = inputDeviceOptions.find(d => d.deviceId === inputDeviceSelect.value);
      let selectedOutputDeviceId = outputDeviceSelect.disabled ? 'default' : outputDeviceSelect.value;
      let outputDevice = outputById(selectedOutputDeviceId);
      let replacedOutput = null;
      const recordReplacement = (reason, errorName) => {
        replacedOutput = { id: selectedOutputDeviceId, label: outputDevice?.label || '' };
        rememberDiagnosticNames('id', [replacedOutput.id]);
        rememberDiagnosticNames('device', [replacedOutput.label]);
        recordDiagnosticEvent('outputFallback', { reason, errorName, result: 'unknown',
          outputSelection: 'explicit', outputDeviceLabel: replacedOutput.label });
      };
      const selectedSampleRate = parseInt(sampleRateSelect.value, 10);
      const useInputWithPlayer = useInputWithPlayerCheckbox.checked;
      const outputChannels = parseInt(outputChannelsSelect.value, 10);
      const useWasmDsp = useWasmDspCheckbox ? useWasmDspCheckbox.checked : audioPreferences.useWasmDsp;
      const selectedLatency = latencySelect.value;
      if (!isElectron && outputSupport.hasUserSelection && selectedOutputDeviceId !== 'default') {
        try {
          const selectedDevice = await navigator.mediaDevices.selectAudioOutput({ deviceId: selectedOutputDeviceId });
          if (selectedDevice?.deviceId) {
            selectedOutputDeviceId = selectedDevice.deviceId;
            outputDevice = selectedDevice;
          }
        } catch (error) {
          recordReplacement('selectionRejected', error?.name);
          console.warn('Failed to select audio output device, using default output:', error);
          selectedOutputDeviceId = 'default';
          outputDevice = outputDevices.find(d => d.deviceId === 'default') || null;
        }
      }
      
      // Save preferences
      const preferences = {
        ...(driverBridge && driver !== originalDriver ? { audioDriver: driver } : {}),
        ...(iosDriverSelect && { iosAudioDriver: iosDriverSelect.value }),
        midiInputDeviceKey: document.getElementById('midi-input-device').value,
        midiOutputDeviceKey: document.getElementById('midi-output-device').value,
        replayGainMode: document.getElementById('replay-gain-mode').value,
        replayGainTarget: document.getElementById('replay-gain-target').value,
        replayGainPreampDb: parseFloat(document.getElementById('replay-gain-preamp').value),
        replayGainAutoCoverage: parseFloat(document.getElementById('replay-gain-coverage').value),
        replayGainPreventClipping: document.getElementById('replay-gain-prevent-clipping').checked,
        replayGainPeakCeilingDb: parseFloat(document.getElementById('replay-gain-ceiling').value),
        replayGainSource: document.getElementById('replay-gain-source').value,
        replayGainAnalyzeBeforePlay: document.getElementById('replay-gain-analyze-before-play')?.checked ?? false,
        replayGainTagTargetLufs: parseFloat(document.getElementById('replay-gain-tag-target').value),
        inputDeviceId: inputDeviceSelect.value,
        outputDeviceId: selectedOutputDeviceId,
        inputDeviceLabel: inputDeviceSelect.value === APP_AUDIO_INPUT_DEVICE_ID ? '' : inputDevice?.label || '',
        outputDeviceLabel: outputDevice?.label || '',
        sampleRate: selectedSampleRate,
        ...(resamplingQualitySelect && resamplingAvailable() ? { resamplingQuality: resamplingQualitySelect.value } : {}),
        useInputWithPlayer: useInputWithPlayer,
        useWasmDsp: useWasmDsp,
        gaplessPlayback: gaplessPlaybackCheckbox.checked,
        outputChannels: outputChannels,
        ...(channelMapDraft.deviceChannelMaps !== audioPreferences.deviceChannelMaps && { deviceChannelMaps: channelMapDraft.deviceChannelMaps }),
        ...(exclusiveCheckbox && exclusiveAvailable() ? { wasapiExclusive: exclusiveCheckbox.checked } : {}),
        ...(androidHost || driver !== 'standard'
          ? Object.fromEntries(Object.entries(selectedBufferSettings()).filter(([key, value]) =>
              value !== bufferValue(key, audioPreferences)))
          : { latencyHint: selectedLatency })
      };
      
      if (iosHost && Number(bufferSelect.value) !== iosRoutes.preferredBufferMs) {
        const ms = Number(bufferSelect.value);
        try { iosRoutes = await getIOSBridge().request('audio.setBuffer', { ms }); }
        catch (error) {
          console.warn('iOS buffer preference could not be saved:', error);
          window.uiManager?.setError?.('error.audioSettingsSaveFailed', true);
          return;
        }
      }
      const effectivePreferences = mergeWebAudioPreferences(audioPreferences, preferences);
      const appliedPreferences = driverBridge ? effectivePreferences : preferences;
      const inputChanged = effectivePreferences.inputDeviceId !== audioPreferences.inputDeviceId;
      const appInput = appAudio && effectivePreferences.inputDeviceId === APP_AUDIO_INPUT_DEVICE_ID;
      const leavingAppInput = appAudio && inputChanged && audioPreferences.inputDeviceId === APP_AUDIO_INPUT_DEVICE_ID;
      const stopApp = leavingAppInput && effectivePreferences.inputDeviceId === NO_AUDIO_INPUT_DEVICE_ID;
      const midi = {midiInputDeviceKey:effectivePreferences.midiInputDeviceKey,
        midiOutputDeviceKey:effectivePreferences.midiOutputDeviceKey};
      const player = pickPlayerPreferences(effectivePreferences);
      const hasChanges = fields => Object.keys(fields).some(key => fields[key] !== audioPreferences[key]);
      const midiChanged = hasChanges(midi);
      const playerChanged = hasChanges(player);
      if (iosDriverSelect && preferences.iosAudioDriver !== iosAudioDriver(audioPreferences)) {
        if (!await saveAudioPreferences(false, effectivePreferences)) {
          window.uiManager?.setError?.('error.audioSettingsSaveFailed', true);
          return;
        }
        closeDialog();
        await window.app.reloadWithPipelineState();
        return;
      }
      if (iosHost && !inputChanged && !midiChanged && !playerChanged &&
          audioPipelineConfigurationEqual(audioPreferences, effectivePreferences)) {
        closeDialog();
        callback?.(effectivePreferences);
        return;
      }
      if (!androidHost && (!inputChanged || appInput || stopApp) &&
          (appInput || stopApp || midiChanged || playerChanged) &&
          audioPipelineConfigurationEqual(audioPreferences,effectivePreferences)) {
        const candidate = appInput && appPicker.selected();
        const needsCandidate = appInput && !appAudio.busy && !appAudio.hasSelection && !candidate &&
          (inputChanged || !midiChanged && !playerChanged);
        if (needsCandidate || candidate && !candidate.sameOutput) { appPicker.render(); return; }

        // Each in-place save has its own main-process contract. Advance the dialog's
        // baseline after each success so a retry never repeats a confirmed change.
        const saveFields = async (fields, applyInPlace) => {
          if (!await saveAudioPreferences(isElectron,fields,{applyInPlace}))
            throw new Error('Could not save ' + applyInPlace);
          audioPreferences = {...audioPreferences,...fields};
          if (window.audioManager?._setAudioPreferencesMirror) {
            window.audioManager._setAudioPreferencesMirror(audioPreferences);
          } else {
            window.audioPreferences = audioPreferences;
            if (window.electronIntegration) window.electronIntegration.audioPreferences = audioPreferences;
          }
        };
        try {
          if (midiChanged) {
            await saveFields(midi,'midi-devices');
            await applyMidiDevicePreferences(audioPreferences);
          }
          if (playerChanged) {
            if (typeof window.audioManager?.applyPlayerPreferences === 'function') {
              if (!appInput && !stopApp && !midiChanged) closeDialog();
              const next = {...audioPreferences,...player,outputDeviceLabel:effectivePreferences.outputDeviceLabel,
                inputDeviceLabel:inputChanged ? audioPreferences.inputDeviceLabel : effectivePreferences.inputDeviceLabel};
              const error = await window.audioManager.applyPlayerPreferences(next);
              if (error) throw error;
              audioPreferences = next;
            } else await saveFields(player,'player-preferences');
          }
          if (stopApp && !await appAudio.stop()) return;
          if (inputChanged) await saveFields({inputDeviceId:effectivePreferences.inputDeviceId,inputDeviceLabel:''},'app-audio');
        } catch (error) {
          console.error('Failed to apply audio preferences:',error);
          window.uiManager?.setError?.('error.audioSettingsSaveFailed',true);
          return;
        }
        if (candidate) {
          applyButton.disabled = true;
          try {
            if (!await appAudio.select(candidate)) { await appPicker.reselect(); return; }
          } finally { applyButton.disabled = false; }
        }
        if (stopApp) window.audioManager.ioManager.setInput('none',true);
        closeDialog();
        callback?.(audioPreferences);
        return;
      }

      const midiOnlyChange = isMidiDeviceOnlyChange(audioPreferences, effectivePreferences);
      const playerOnlyChange = isPlayerPreferenceOnlyChange(audioPreferences, effectivePreferences);

      if ((appAudio?.busy || appAudio?.waiting || leavingAppInput) && !await appAudio.stop(
        appInput ? 'outputChanged' : undefined)) return;
      const applyThroughAudioManager = !isElectron ||
        canApplySilentInputWithoutReload(audioPreferences, appliedPreferences);
      if (applyThroughAudioManager &&
          window.audioManager && typeof window.audioManager.reset === 'function') {
        let settings = appliedPreferences;
        if (androidHost) {
          settings = playerOnlyChange ? pickPlayerPreferences(effectivePreferences)
            : midiOnlyChange ? {} : { ...appliedPreferences };
          if (!outputChannelsChanged) delete settings.outputChannels;
          for (const key of ['midiInputDeviceKey', 'midiOutputDeviceKey']) {
            if ((effectivePreferences[key] || '') !== (audioPreferences[key] || '')) {
              settings[key] = effectivePreferences[key] || '';
            } else {
              delete settings[key];
            }
          }
        }
        closeDialog();
        let resetResult = '';
        try {
          const manager = window.audioManager.contextManager;
          if (manager) manager.pendingDiagnosticOutput = replacedOutput;
          try {
            resetResult = await window.audioManager.reset(settings);
          } finally {
            if (manager && manager.pendingDiagnosticOutput === replacedOutput) manager.pendingDiagnosticOutput = null;
          }
          if (resetResult) {
            console.error('Failed to apply audio preferences:', resetResult);
          }
        } catch (error) {
          console.error('Failed to apply audio preferences:', error);
          resetResult = error || true;
        }
        if (androidHost && resetResult?.code === 'cancelled') return;
        if (resetResult && window.uiManager) {
          let errorKey = 'error.audioResetFailed';
          if (androidHost && resetResult.code === 'unsupported-format') {
            errorKey = 'dialog.audioConfig.driver.format';
          } else if (androidHost && resetResult.code === 'permission-denied') {
            errorKey = 'error.androidMicrophonePermissionDenied';
          } else if (androidHost && resetResult.code === 'midi-unavailable') {
            errorKey = 'dialog.audioConfig.midiDevices.unavailable';
          } else if (androidHost && (playerOnlyChange || midiOnlyChange)) {
            errorKey = 'error.audioSettingsSaveFailed';
          }
          window.uiManager.setError(errorKey, true);
        }
        if (callback) {
          callback(androidHost ? window.audioPreferences : appliedPreferences);
        }
        if (!androidHost && !resetResult) await applyMidiDevicePreferences(appliedPreferences);
        return;
      }
      if (androidHost) {
        window.uiManager?.setError?.('error.audioSettingsSaveFailed', true);
        return;
      }

      // Save and close
      const saved = await saveAudioPreferences(isElectron, preferences);
      if (!saved) {
        window.uiManager?.setError?.('error.audioSettingsSaveFailed', true);
        return;
      }
      window.audioPreferences = appliedPreferences;
      if (window.electronIntegration) window.electronIntegration.audioPreferences = appliedPreferences;

      // Update AudioWorklet with the new channel configuration
      if (isElectron && window.audioManager && window.audioManager.updateAudioConfig) {
        window.audioManager.updateAudioConfig(appliedPreferences);
      } else if (isElectron && window.workletNode) {
        // Fallback if audioManager is not available
        window.workletNode.port.postMessage({
          type: 'updateAudioConfig',
          outputChannels: preferences.outputChannels
        });
      }
      
      // Remove dialog
      closeDialog();
      
      // Call callback if provided
      if (callback) {
        callback(appliedPreferences);
      }
      
      if (isElectron) window.uiManager?.setError?.('dialog.audioConfig.updatedMessage');
      } finally {
        applyInProgress = false;
        cancelButton.disabled = false;
        applyButton.disabled = loadingDriver;
      }
    }
  } catch (error) {
    console.error('Failed to show audio config dialog:', error);
  }
}
