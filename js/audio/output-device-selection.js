export function findPreferredOutputDevice(devices, { outputDeviceId, outputDeviceLabel }) {
    const outputs = devices.filter(device => device.kind === 'audiooutput' && device.deviceId);
    const exactMatch = outputs.find(device => device.deviceId === outputDeviceId);
    if (exactMatch || !outputDeviceLabel || outputDeviceId === 'default') return exactMatch;

    // The system default is an alias. A name can identify a physical output only if it is unique.
    const matches = outputs.filter(device => device.deviceId !== 'default' && device.label === outputDeviceLabel);
    return matches.length === 1 ? matches[0] : undefined;
}
