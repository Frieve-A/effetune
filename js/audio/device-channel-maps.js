// Channel assignments chosen for each native audio device, saved in the audio preference
// `deviceChannelMaps`. The preference is a JSON string so that every settings comparison
// sees a changed assignment as a changed value. Each map lists zero-based device channels
// in pipeline order; a device without a map uses its first channels.
const readMaps = preferences => JSON.parse(preferences?.deviceChannelMaps || '{}');

export function channelMapFor(preferences, direction, deviceId) {
  return readMaps(preferences)[direction]?.[deviceId];
}

export function withChannelMap(preferences, direction, deviceId, map) {
  const maps = readMaps(preferences);
  if (!map && !maps[direction]?.[deviceId]) return preferences;
  maps[direction] = {...maps[direction]};
  if (map) maps[direction][deviceId] = map;
  else delete maps[direction][deviceId];
  return {...preferences, deviceChannelMaps: JSON.stringify(maps)};
}

// A device can have more channels assigned than the current output setting uses.
export function outputChannelMapFor(preferences, deviceId) {
  return channelMapFor(preferences, 'output', deviceId)?.slice(0, preferences.outputChannels || 2);
}
