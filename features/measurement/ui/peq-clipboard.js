import { channelDisplayLabel, channelIndexOf, peqChannelTokenFor } from '../audio-utils/channel-selection.js';

const PEQ_DESCRIPTORS = {
    five: {
        name: '5Band PEQ',
        frequencies: [100, 316, 1000, 3160, 10000],
        patterns: {
            3: '10101',
            4: '11011',
            5: '11111'
        }
    },
    fifteen: {
        name: '15Band PEQ',
        frequencies: [
            25, 40, 63, 100, 160, 250, 400, 630, 1000,
            1600, 2500, 4000, 6300, 10000, 16000
        ],
        patterns: {
            6: '001010101010100',
            7: '010101010101010',
            8: '101010101010101',
            9: '101011010110101',
            10: '101101101101101',
            11: '101110111011101',
            12: '110111101111011',
            13: '111011111110111',
            14: '111111101111111',
            15: '111111111111111'
        }
    }
};

function buildPEQEffect(parameters, channel, bandCount) {
    const descriptor = bandCount >= 6 ? PEQ_DESCRIPTORS.fifteen : PEQ_DESCRIPTORS.five;
    const pattern = descriptor.patterns[bandCount] || '1'.repeat(descriptor.frequencies.length);
    const sortedParameters = [...parameters]
        .sort((left, right) => left.frequency - right.frequency);
    const effect = { nm: descriptor.name, en: true };
    if (channel) effect.ch = channel;

    let parameterIndex = 0;
    for (let index = 0; index < descriptor.frequencies.length; index += 1) {
        const enabled = pattern[index] === '1';
        const parameter = enabled && parameterIndex < sortedParameters.length &&
            parameterIndex < bandCount ? sortedParameters[parameterIndex++] : null;
        effect[`f${index}`] = parameter ? parameter.frequency : descriptor.frequencies[index];
        effect[`g${index}`] = parameter ? parameter.gain : 0;
        effect[`q${index}`] = parameter ? parameter.Q : 1;
        effect[`t${index}`] = 'pk';
        effect[`e${index}`] = enabled;
    }

    return effect;
}

function selectedPEQChannelToken(measurement, selectedChannel) {
    const isMultiChannelMeasurement = measurement.outputChannel === 'multi' ||
        (Array.isArray(measurement.outputChannels) && measurement.outputChannels.length > 1);
    const sourceChannel = selectedChannel === 'all' && isMultiChannelMeasurement
        ? null
        : selectedChannel && selectedChannel !== 'all' ? selectedChannel : measurement.outputChannel;
    if (sourceChannel === undefined || sourceChannel === null ||
        sourceChannel === 'all' || sourceChannel === 'both' || sourceChannel === 'multi') {
        return null;
    }
    return peqChannelTokenFor(sourceChannel);
}

export function buildPEQClipboardPayload(measurement, bandCount, selectedChannel) {
    const channel = selectedPEQChannelToken(measurement, selectedChannel);
    return JSON.stringify([
        buildPEQEffect(measurement.peqParameters, channel, bandCount)
    ], null, 2);
}

export function buildPerChannelPEQClipboardPayload(perChannelParameters, bandCount) {
    return JSON.stringify(perChannelParameters.map(({ channel, peqParams }) =>
        buildPEQEffect(peqParams, peqChannelTokenFor(channel), bandCount)), null, 2);
}

// Slots follow the output channels from Ch 1; channels past Ch 2 need the all-channel routing.
function applySlotRouting(effect, index) {
    if (index >= 2) effect.ch = 'A';
}

// Room EQ reads saved measurements by id; a multichannel measurement is exposed to it
// as one virtual measurement per channel (see js/measurement-store/client.js).
export function buildRoomEqClipboardPayload(measurement) {
    const effect = { nm: 'Room EQ', en: true };
    const channels = Array.isArray(measurement.outputChannels) ? measurement.outputChannels : [];
    if (channels.length > 1) {
        for (const channel of channels) {
            const index = channelIndexOf(channel);
            effect[`ms${index}`] = `${measurement.id}::ch=${channel}`;
            effect[`mn${index}`] = `${measurement.name} [${channelDisplayLabel(channel)}]`;
            applySlotRouting(effect, index);
        }
    } else {
        const channel = selectedPEQChannelToken(measurement);
        if (channel) effect.ch = channel;
        effect.ms = measurement.id;
        effect.mn = measurement.name;
    }
    return JSON.stringify([effect], null, 2);
}

export function buildMultiChannelPanelClipboardPayload({ channels, delayAvailable }, inverted = []) {
    const length = Math.max(...channels.map(entry => entry.index)) + 1;
    const effect = { nm: 'MultiChannel Panel', en: true, v: Array(length).fill(0) };
    if (delayAvailable) effect.d = Array(length).fill(0);
    if (inverted.length) effect.p = Array(length).fill(false);
    for (const { channel, index, volumeDb, delayMs } of channels) {
        applySlotRouting(effect, index);
        effect.v[index] = volumeDb;
        if (delayAvailable) effect.d[index] = delayMs;
        if (effect.p) effect.p[index] = inverted.includes(channel);
    }
    return JSON.stringify([effect], null, 2);
}

export async function copyPEQClipboardPayload(measurement, bandCount, writeText, selectedChannel) {
    const payload = buildPEQClipboardPayload(measurement, bandCount, selectedChannel);
    if (!await writeText(payload)) throw new Error('Clipboard write was rejected');
    return payload;
}

export async function copyPerChannelPEQClipboardPayload(perChannelParameters, bandCount, writeText) {
    const payload = buildPerChannelPEQClipboardPayload(perChannelParameters, bandCount);
    if (!await writeText(payload)) throw new Error('Clipboard write was rejected');
    return payload;
}
