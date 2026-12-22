// Parameter descriptions for the remote `describeEffects` op, for keys that neither a
// standard PluginBase control nor the generated DSP catalog describes (graphs, hand-built
// widgets, JS-only effects). Keyed by plugin class name, then by short key; each entry has
// the shape of a describeEffects `params` entry (docs/remote-v1.md). The ranges follow what
// each effect's setParameters() clamps to; tests/esm/remote-describe-real-app-electron-browser.test.mjs
// fails when a key of any effect is left undescribed or a range here stops matching.
// Kept out of the plugin files so that editing a description does not change the plugin
// source hashes the DSP parity goldens record.

import { SPEAKER_VIRTUALIZER_LAYOUTS, SURROUND_ANGLES, REAR_ANGLES, HEIGHT_ANGLES } from '../speaker-virtualizer/layouts.js';

const SOUNDFONT_PRESET_HINT = Object.freeze({
    control: 'number', min: -1, max: 8388607, step: 1, unit: '', scale: 'linear', integer: true
});

export const PARAMETER_HINTS = Object.freeze({
    BassManagementPlugin: Object.freeze({
        ro: { items: { control: 'select', label: 'Role', options: [{ value: 0, label: 'Full Range' }, { value: 1, label: 'Managed' }, { value: 2, label: 'LFE' }, { value: 3, label: 'Unused' }] }, description: 'One role per input channel (16 entries, Ch 1 first).' },
        fc: { items: { control: 'number', label: 'Crossover Frequency', min: 20, max: 300, step: 1, unit: 'Hz', scale: 'log', integer: true }, description: 'Crossover frequency of each managed input channel (16 entries).' },
        sl: { items: { control: 'select', label: 'Crossover Slope', options: [{ value: 24, label: '24dB' }, { value: 48, label: '48dB' }, { value: 96, label: '96dB' }] }, description: 'Crossover slope of each managed input channel (16 entries).' },
        rt: { items: { control: 'number', label: 'Sub Routing Mask', min: 0, max: 65535, step: 1, unit: '', scale: 'linear', integer: true }, description: 'Per input channel, a bit mask of subwoofer outputs it feeds: bit n is output Ch n+1, which must also be set in su.' },
        ri: { items: { control: 'number', label: 'Sub Polarity Inversion Mask', min: 0, max: 65535, step: 1, unit: '', scale: 'linear', integer: true }, description: 'Per input channel, the bits of rt whose subwoofer feed is polarity inverted; bits not in rt are cleared.' },
        su: { control: 'number', label: 'Subwoofer Outputs Mask', min: 0, max: 65535, step: 1, unit: '', scale: 'linear', integer: true, description: 'Bit mask of output channels used as subwoofers (bit n is Ch n+1); 0 turns bass management off.' },
        ch: { control: 'select', label: 'Channel', options: [{ value: 'A', label: 'All' }], description: 'Bass Management always processes all channels.' }
    }),
    BrickwallLimiterPlugin: Object.freeze({
        os: { control: 'select', label: 'Oversampling', options: [{ value: 1, label: '1x' }, { value: 2, label: '2x' }, { value: 4, label: '4x' }, { value: 8, label: '8x' }], description: 'Any other value rejects the whole parameter update.' },
        pluginType: { format: 'internal', label: 'Plugin Type', description: 'Always "BrickwallLimiterPlugin"; written by the effect for identification and ignored when set.' }
    }),
    CrosstalkCancellationPlugin: Object.freeze({
        ll: { format: 'measurement-channel-id', label: 'L Speaker → Left Ear', description: 'A saved measurement channel id "<measurement id>::ch=<channel>" from the app\'s measurement store (at most 160 characters), or "" when unassigned; ll/rl and lr/rr each take two channels of one measurement.' },
        lr: { format: 'measurement-channel-id', label: 'L Speaker → Right Ear', description: 'A saved measurement channel id "<measurement id>::ch=<channel>" from the app\'s measurement store (at most 160 characters), or "" when unassigned; ll/rl and lr/rr each take two channels of one measurement.' },
        rl: { format: 'measurement-channel-id', label: 'R Speaker → Left Ear', description: 'A saved measurement channel id "<measurement id>::ch=<channel>" from the app\'s measurement store (at most 160 characters), or "" when unassigned; ll/rl and lr/rr each take two channels of one measurement.' },
        rr: { format: 'measurement-channel-id', label: 'R Speaker → Right Ear', description: 'A saved measurement channel id "<measurement id>::ch=<channel>" from the app\'s measurement store (at most 160 characters), or "" when unassigned; ll/rl and lr/rr each take two channels of one measurement.' },
        fd: { format: 'internal', label: 'Filter Delay', description: 'Always Taps / 2 in samples; derived by the effect and ignored when set.' }
    }),
    FIRCrossoverPlugin: Object.freeze({
        bc: { control: 'select', label: 'Band Count', options: [{ value: 2, label: '2' }, { value: 3, label: '3' }, { value: 4, label: '4' }], description: 'Limited to half the output channel count (at most 4).' },
        f1: { control: 'number', label: 'Freq 1', min: 10, max: 40000, step: 1, unit: 'Hz', scale: 'log', description: 'Active crossover frequencies are kept in ascending order, at least 1 Hz apart.' },
        s1: { control: 'select', label: 'Slope 1', options: [{ value: -24, label: '24dB' }, { value: -48, label: '48dB' }, { value: -72, label: '72dB' }, { value: -96, label: '96dB' }, { value: -144, label: '144dB' }, { value: -192, label: '192dB' }, { value: -288, label: '288dB' }, { value: -384, label: '384dB' }] },
        f2: { control: 'number', label: 'Freq 2', min: 10, max: 40000, step: 1, unit: 'Hz', scale: 'log', description: 'Active crossover frequencies are kept in ascending order, at least 1 Hz apart.' },
        s2: { control: 'select', label: 'Slope 2', options: [{ value: -24, label: '24dB' }, { value: -48, label: '48dB' }, { value: -72, label: '72dB' }, { value: -96, label: '96dB' }, { value: -144, label: '144dB' }, { value: -192, label: '192dB' }, { value: -288, label: '288dB' }, { value: -384, label: '384dB' }] },
        f3: { control: 'number', label: 'Freq 3', min: 10, max: 40000, step: 1, unit: 'Hz', scale: 'log', description: 'Active crossover frequencies are kept in ascending order, at least 1 Hz apart.' },
        s3: { control: 'select', label: 'Slope 3', options: [{ value: -24, label: '24dB' }, { value: -48, label: '48dB' }, { value: -72, label: '72dB' }, { value: -96, label: '96dB' }, { value: -144, label: '144dB' }, { value: -192, label: '192dB' }, { value: -288, label: '288dB' }, { value: -384, label: '384dB' }] }
    }),
    FiveBandFIRPEQPlugin: Object.freeze({
        fd: { format: 'internal', label: 'FIR Delay', description: 'Computed from the phase mode and taps (0 or taps / 2 samples); values sent are ignored.' },
        dy: { format: 'internal', label: 'Delay', description: 'Always 0; values sent are ignored.' },
        gn: { format: 'internal', label: 'Gain', description: 'Always 0; values sent are ignored.' },
        f0: { control: 'number', label: 'Band 1 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
        g0: { control: 'number', label: 'Band 1 Gain', min: -20, max: 20, step: 0.1, unit: 'dB', scale: 'linear' },
        q0: { control: 'number', label: 'Band 1 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
        s0: { control: 'number', label: 'Band 1 Slope', min: 0.1, max: 384, step: 0.1, unit: 'dB/oct', scale: 'log' },
        t0: { control: 'select', label: 'Band 1 Type', options: [{ value: 'pk', label: 'Peaking' }, { value: 'lp', label: 'LowPass' }, { value: 'hp', label: 'HighPass' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'bp', label: 'BandPass' }, { value: 'no', label: 'Notch' }] },
        e0: { control: 'checkbox', label: 'Band 1 Enabled' },
        f1: { control: 'number', label: 'Band 2 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
        g1: { control: 'number', label: 'Band 2 Gain', min: -20, max: 20, step: 0.1, unit: 'dB', scale: 'linear' },
        q1: { control: 'number', label: 'Band 2 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
        s1: { control: 'number', label: 'Band 2 Slope', min: 0.1, max: 384, step: 0.1, unit: 'dB/oct', scale: 'log' },
        t1: { control: 'select', label: 'Band 2 Type', options: [{ value: 'pk', label: 'Peaking' }, { value: 'lp', label: 'LowPass' }, { value: 'hp', label: 'HighPass' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'bp', label: 'BandPass' }, { value: 'no', label: 'Notch' }] },
        e1: { control: 'checkbox', label: 'Band 2 Enabled' },
        f2: { control: 'number', label: 'Band 3 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
        g2: { control: 'number', label: 'Band 3 Gain', min: -20, max: 20, step: 0.1, unit: 'dB', scale: 'linear' },
        q2: { control: 'number', label: 'Band 3 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
        s2: { control: 'number', label: 'Band 3 Slope', min: 0.1, max: 384, step: 0.1, unit: 'dB/oct', scale: 'log' },
        t2: { control: 'select', label: 'Band 3 Type', options: [{ value: 'pk', label: 'Peaking' }, { value: 'lp', label: 'LowPass' }, { value: 'hp', label: 'HighPass' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'bp', label: 'BandPass' }, { value: 'no', label: 'Notch' }] },
        e2: { control: 'checkbox', label: 'Band 3 Enabled' },
        f3: { control: 'number', label: 'Band 4 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
        g3: { control: 'number', label: 'Band 4 Gain', min: -20, max: 20, step: 0.1, unit: 'dB', scale: 'linear' },
        q3: { control: 'number', label: 'Band 4 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
        s3: { control: 'number', label: 'Band 4 Slope', min: 0.1, max: 384, step: 0.1, unit: 'dB/oct', scale: 'log' },
        t3: { control: 'select', label: 'Band 4 Type', options: [{ value: 'pk', label: 'Peaking' }, { value: 'lp', label: 'LowPass' }, { value: 'hp', label: 'HighPass' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'bp', label: 'BandPass' }, { value: 'no', label: 'Notch' }] },
        e3: { control: 'checkbox', label: 'Band 4 Enabled' },
        f4: { control: 'number', label: 'Band 5 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
        g4: { control: 'number', label: 'Band 5 Gain', min: -20, max: 20, step: 0.1, unit: 'dB', scale: 'linear' },
        q4: { control: 'number', label: 'Band 5 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
        s4: { control: 'number', label: 'Band 5 Slope', min: 0.1, max: 384, step: 0.1, unit: 'dB/oct', scale: 'log' },
        t4: { control: 'select', label: 'Band 5 Type', options: [{ value: 'pk', label: 'Peaking' }, { value: 'lp', label: 'LowPass' }, { value: 'hp', label: 'HighPass' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'bp', label: 'BandPass' }, { value: 'no', label: 'Notch' }] },
        e4: { control: 'checkbox', label: 'Band 5 Enabled' }
    }),
    GroupDelayEqPlugin: plugin => {
        const limit = plugin._delayLimitMs();
        return Object.freeze({
            d0: { control: 'number', label: '25 Hz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d1: { control: 'number', label: '40 Hz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d2: { control: 'number', label: '63 Hz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d3: { control: 'number', label: '100 Hz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d4: { control: 'number', label: '160 Hz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d5: { control: 'number', label: '250 Hz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d6: { control: 'number', label: '400 Hz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d7: { control: 'number', label: '630 Hz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d8: { control: 'number', label: '1.0 kHz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d9: { control: 'number', label: '1.6 kHz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d10: { control: 'number', label: '2.5 kHz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d11: { control: 'number', label: '4.0 kHz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d12: { control: 'number', label: '6.3 kHz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d13: { control: 'number', label: '10 kHz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            d14: { control: 'number', label: '16 kHz Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' }
        });
    },
    GroupDelayPEQPlugin: plugin => {
        const limit = plugin._delayLimitMs();
        return Object.freeze({
            t0: { control: 'select', label: 'Band 1 Type', options: [{ value: 'pk', label: 'Peak' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'fl', label: 'FilterGD' }] },
            f0: { control: 'number', label: 'Band 1 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
            d0: { control: 'number', label: 'Band 1 Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            q0: { control: 'number', label: 'Band 1 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
            e0: { control: 'checkbox', label: 'Band 1 Enabled' },
            t1: { control: 'select', label: 'Band 2 Type', options: [{ value: 'pk', label: 'Peak' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'fl', label: 'FilterGD' }] },
            f1: { control: 'number', label: 'Band 2 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
            d1: { control: 'number', label: 'Band 2 Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            q1: { control: 'number', label: 'Band 2 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
            e1: { control: 'checkbox', label: 'Band 2 Enabled' },
            t2: { control: 'select', label: 'Band 3 Type', options: [{ value: 'pk', label: 'Peak' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'fl', label: 'FilterGD' }] },
            f2: { control: 'number', label: 'Band 3 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
            d2: { control: 'number', label: 'Band 3 Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            q2: { control: 'number', label: 'Band 3 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
            e2: { control: 'checkbox', label: 'Band 3 Enabled' },
            t3: { control: 'select', label: 'Band 4 Type', options: [{ value: 'pk', label: 'Peak' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'fl', label: 'FilterGD' }] },
            f3: { control: 'number', label: 'Band 4 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
            d3: { control: 'number', label: 'Band 4 Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            q3: { control: 'number', label: 'Band 4 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
            e3: { control: 'checkbox', label: 'Band 4 Enabled' },
            t4: { control: 'select', label: 'Band 5 Type', options: [{ value: 'pk', label: 'Peak' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }, { value: 'fl', label: 'FilterGD' }] },
            f4: { control: 'number', label: 'Band 5 Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' },
            d4: { control: 'number', label: 'Band 5 Delay', min: -limit, max: limit, step: 0.1, unit: 'ms', scale: 'linear', description: 'Clamped to +/- floor((tp * 7 / 16) / sampleRate * 10000) / 10 ms, which depends on the taps (tp) and the sample rate.' },
            q4: { control: 'number', label: 'Band 5 Q', min: 0.1, max: 100, step: 0.01, unit: '', scale: 'log' },
            e4: { control: 'checkbox', label: 'Band 5 Enabled' }
        });
    },
    HeadphoneEQPlugin: Object.freeze({
        fd: { format: 'internal', label: 'FIR Delay', description: 'Computed from the phase mode and taps (0 or taps / 2 samples); values sent are ignored.' },
        ...Object.fromEntries(Array.from({ length: 5 }, (_, band) => [
            [`ea${band}`, { control: 'checkbox', label: `Target Adjust ${band + 1} Enabled` }],
            [`ta${band}`, { control: 'select', label: `Target Adjust ${band + 1} Type`, options: [{ value: 'pk', label: 'Peaking' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }] }],
            [`fa${band}`, { control: 'number', label: `Target Adjust ${band + 1} Frequency`, min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' }],
            [`ga${band}`, { control: 'number', label: `Target Adjust ${band + 1} Gain`, min: -20, max: 20, step: 0.1, unit: 'dB', scale: 'linear' }],
            [`qa${band}`, { control: 'number', label: `Target Adjust ${band + 1} Q`, min: 0.1, max: 10, step: 0.01, unit: '', scale: 'linear', description: 'Limited to 2 for ls and hs bands.' }]
        ]).flat()),
        mr: { items: { control: 'number', label: 'Measurement Level', unit: 'dB', scale: 'linear' }, description: 'Headphone measurement: 241 levels at 20 * 1000^(i / 240) Hz (1/24 octave, 20 Hz to 20 kHz), or [] for none. Other lengths or non-finite values are ignored.' },
        mt: { items: { control: 'number', label: 'Target Level', unit: 'dB', scale: 'linear' }, description: 'Target curve on the same 241-point grid as mr, or [] for none. Other lengths or non-finite values are ignored.' },
        mn: { format: 'text', label: 'Measurement Name', description: 'Display name of the measurement in mr.' },
        tn: { format: 'text', label: 'Target Name', description: 'Display name of the target curve in mt.' }
    }),
    IRReverbPlugin: Object.freeze({
        ir: { format: 'ir-id', label: 'Impulse Response', description: 'IR library id: 24 lowercase hex characters (see listIRs), or "" for none; anything else is stored as "".' }
    }),
    MatrixPlugin: Object.freeze({
        mx: { format: 'routing', label: 'Matrix Routing', description: 'Concatenated routes, each two lowercase hex digits <input><output> (channel 0-f, 0 = Ch 1) with an optional "p" prefix for phase inversion, e.g. "0011" is L->L and R->R and "p01" is L->R inverted; "" mutes all outputs.' }
    }),
    ModalResonatorPlugin: Object.freeze({
        sr: { control: 'select', label: 'Selected Resonator', options: [{ value: 0, label: 'Resonator 1' }, { value: 1, label: 'Resonator 2' }, { value: 2, label: 'Resonator 3' }, { value: 3, label: 'Resonator 4' }, { value: 4, label: 'Resonator 5' }], description: 'The resonator tab shown in the UI; it does not change the sound.' }
    }),
    MultiChannelPanelPlugin: Object.freeze({
        l: { items: { control: 'checkbox', label: 'Link' }, description: 'Entry i links Ch i+1 to Ch i+2 (7 entries for 8 channels, 15 for 16); linked channels share mute, solo, volume and delay. A given array replaces all links.' }
    }),
    MultibandBalancePlugin: Object.freeze({
        f4: { control: 'number', label: 'Freq 4', min: 1000, max: 20000, step: 1, unit: 'Hz', scale: 'linear', minKey: 'f3', description: 'Highest crossover; clamped to max(Freq 3, 1000)..20000 Hz.' }
    }),
    MultibandCompressorPlugin: Object.freeze({
        f4: { control: 'number', label: 'Freq 4', min: 1000, max: 20000, step: 1, unit: 'Hz', scale: 'linear', minKey: 'f3', description: 'Highest crossover; clamped to max(Freq 3, 1000)..20000 Hz.' }
    }),
    MultibandExpanderPlugin: Object.freeze({
        f4: { control: 'number', label: 'Freq 4', min: 1000, max: 20000, step: 1, unit: 'Hz', scale: 'linear', minKey: 'f3', description: 'Highest crossover; clamped to max(Freq 3, 1000)..20000 Hz.' }
    }),
    NoteSpectrogramPlugin: Object.freeze({
        mn: { control: 'number', label: 'Lowest Note', min: 21, max: 108, step: 1, unit: 'MIDI note', scale: 'linear', integer: true },
        mx: { control: 'number', label: 'Highest Note', min: 21, max: 108, step: 1, unit: 'MIDI note', scale: 'linear', integer: true }
    }),
    OscillatorPlugin: Object.freeze({
        wf: { control: 'select', label: 'Waveform Type', options: [{ value: 'sine', label: 'Sine' }, { value: 'sawtooth', label: 'Sawtooth' }, { value: 'triangle', label: 'Triangle' }, { value: 'square', label: 'Square' }, { value: 'impulse', label: 'Impulse' }, { value: 'white', label: 'White Noise' }, { value: 'pink', label: 'Pink Noise' }] }
    }),
    OscilloscopePlugin: Object.freeze({
        dt: { control: 'number', label: 'Display Time', min: 0.001, max: 10, step: 0.001, unit: 's', scale: 'log' },
        tm: { control: 'select', label: 'Trigger Mode', options: [{ value: 'Auto', label: 'Auto' }, { value: 'Normal', label: 'Normal' }, { value: 'Off', label: 'Off' }] },
        tl: { control: 'number', label: 'Trigger Level', min: -1, max: 1, step: 0.01, unit: '', scale: 'linear' },
        te: { control: 'select', label: 'Trigger Edge', options: [{ value: 'Rising', label: 'Rising' }, { value: 'Falling', label: 'Falling' }] },
        ho: { control: 'number', label: 'Holdoff', min: 0.0001, max: 0.01, step: 0.0001, unit: 's', scale: 'log' },
        dl: { control: 'number', label: 'Display Level', min: -96, max: 0, step: 1, unit: 'dB', scale: 'linear' },
        vo: { control: 'number', label: 'Vertical Offset', min: -1, max: 1, step: 0.01, unit: '', scale: 'linear' }
    }),
    PitchMeterPlugin: Object.freeze({
        mn: { control: 'number', label: 'Lowest Note', min: 21, max: 108, step: 1, unit: 'MIDI note', scale: 'linear', integer: true },
        mx: { control: 'number', label: 'Highest Note', min: 21, max: 108, step: 1, unit: 'MIDI note', scale: 'linear', integer: true }
    }),
    RoomEqPlugin: Object.freeze({
        pa: { control: 'checkbox', label: 'Phase Low Auto', description: 'When on, Phase Low follows the design automatically.' },
        pl: { control: 'number', label: 'Phase Low', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'log', integer: true, description: 'Rounded; with Phase Low Auto off it is at least max(20, ceil(1000 / dw)) Hz.' },
        pq: { control: 'checkbox', label: 'Phase Smoothing Auto', description: 'When on, Phase Smoothing follows the magnitude smoothing (sm).' },
        ps: { control: 'number', label: 'Phase Smoothing', min: 0.02, max: 1, step: 0.01, unit: 'oct', scale: 'linear' },
        rp: { control: 'number', label: 'Reference Point', min: 0, step: 1, unit: '', scale: 'linear', integer: true, description: 'Index of the reference point of the selected measurement; 0 when the measurement has no such point.' },
        bs: { members: { frequency: { control: 'number', label: 'Frequency', min: 20, max: 20000, step: 1, unit: 'Hz', scale: 'linear' }, gain: { control: 'number', label: 'Gain', min: -20, max: 20, step: 0.1, unit: 'dB', scale: 'linear' }, q: { control: 'number', label: 'Q', min: 0.1, max: 10, step: 0.01, unit: '', scale: 'linear', description: 'The editor limits Q to 2 for ls and hs bands; the effect accepts up to 10.' }, type: { control: 'select', label: 'Type', options: [{ value: 'pk', label: 'Peaking' }, { value: 'ls', label: 'LowShelv' }, { value: 'hs', label: 'HighShel' }] }, enabled: { control: 'checkbox', label: 'Enabled' } }, description: 'Five additional EQ bands; send all five objects.' },
        ms: { format: 'measurement-id', label: 'Measurement', description: 'Id of a stored room measurement (at most 160 characters), or an empty string for none.' },
        mn: { format: 'text', label: 'Measurement Name', description: 'Display name of the measurement in ms (at most 160 characters).' },
        dl: { control: 'number', label: 'Delay', min: 0, max: 20, step: 0.01, unit: 'ms', scale: 'linear' }
    }),
    RoomTuningReverbPlugin: Object.freeze({
        cm: { format: 'internal', label: 'Channel Mode', description: 'Fixed at "indep" and ignored when set.' },
        lt: { format: 'internal', label: 'Latency', description: 'Fixed at "128" and ignored when set.' },
        cr: { format: 'internal', label: 'Convolution Rate', description: 'Fixed at "auto" and ignored when set.' },
        dc: { format: 'internal', label: 'Direct Cut', description: 'Always enabled and ignored when set.' },
        co: { format: 'internal', label: 'Cut Offset', description: 'Fixed at 0 ms and ignored when set.' },
        dt: { format: 'internal', label: 'Decay', description: 'Fixed at 100% and ignored when set.' },
        tr: { format: 'internal', label: 'Trim', description: 'Fixed at 100% and ignored when set.' },
        ir: { format: 'ir-id', label: 'Impulse Response', description: 'ID of a previously generated Room Tuning impulse response (24 lowercase hex characters). An empty or malformed ID clears the response.' },
        roomName: { format: 'text', label: 'Room Name', description: 'Display name for the room that produced the saved response. Send with ir. Omit to use an empty name.' },
        roomLayout: { control: 'select', label: 'Layout', options: [{ value: 'current', label: 'Current' }, { value: 'plan', label: 'Plan' }], description: 'Layout used to generate the saved response. Send with ir. Defaults to Current. To generate a new response, use the Room Tuning Reverb controls in the app.' }
    }),
    SFZNotePlayerPlugin: Object.freeze({
        sp0: { ...SOUNDFONT_PRESET_HINT, label: 'Preset', description: 'SF2 preset for detected notes: bank * 128 + program, with program numbered 0–127. Choose a bank/program present in the loaded collection; -1 selects its first playable preset. Does not affect SFZ instruments.' },
        sf: { format: 'sfz-id', label: 'SFZ', description: 'Id (24 lowercase hex characters) of an instrument in the app\'s SFZ library, or an empty string for none.' },
        mn: { control: 'number', label: 'Lowest Note', min: 21, max: 108, step: 1, unit: 'MIDI note', scale: 'linear', integer: true },
        mx: { control: 'number', label: 'Highest Note', min: 21, max: 108, step: 1, unit: 'MIDI note', scale: 'linear', integer: true, minKey: 'mn', description: 'Raised to the Lowest Note when sent below it.' }
    }),
    SoundFontPlayerPlugin: Object.freeze({
        mco: { control: 'number', label: 'Disabled MIDI Channels', min: 0, max: 65535, step: 1, unit: '', scale: 'linear', integer: true, description: 'Each set bit disables one MIDI channel. Bit 0 disables channel 1 and bit 15 disables channel 16. Use 0 to enable all channels. The legacy mc setting selects all channels (0) or one channel (1–16). When both are supplied, mco can also disable the selected channel.' },
        rg: { control: 'checkbox', label: 'Respond to GM', description: 'Play songs that select GM or have no MIDI system reset.' },
        rs: { control: 'checkbox', label: 'Respond to GS', description: 'Play songs that select GS with a MIDI system reset.' },
        rx: { control: 'checkbox', label: 'Respond to XG', description: 'Play songs that select XG with a MIDI system reset.' },
        ...Object.fromEntries(Array.from({ length: 16 }, (_, channel) => [`sp${channel}`, {
            ...SOUNDFONT_PRESET_HINT, label: `Channel ${channel + 1} Preset`,
            description: `SF2 preset for MIDI channel ${channel + 1}: bank * 128 + program, with program numbered 0–127. Choose a bank/program present in the loaded collection; -1 means Follow MIDI (Bank Select and Program Change). Changes apply to new notes. Does not affect SFZ instruments.`
        }])),
        sf: { format: 'sfz-id', label: 'SFZ', description: 'Id (24 lowercase hex characters) of an instrument in the app\'s SFZ library, or an empty string for none.' }
    }),
    SectionPlugin: Object.freeze({
        cm: { format: 'text', label: 'Section Name', description: 'Free text shown as the section name.' }
    }),
    SpatialMapperPlugin: Object.freeze({
        dm: { items: { control: 'number', label: 'Direct Gain', min: -1, max: 1, step: 0.01, unit: '', scale: 'linear' }, description: 'Direct routing matrix: 256 linear gains, row-major 16x16, entry out * 16 + in feeds output Ch out+1 from input component Ch in+1; missing entries are 0.' },
        fm: { items: { control: 'number', label: 'Diffuse Gain', min: -1, max: 1, step: 0.01, unit: '', scale: 'linear' }, description: 'Diffuse routing matrix: 256 linear gains, row-major 16x16, entry out * 16 + in feeds output Ch out+1 from input component Ch in+1; missing entries are 0.' },
        rm: { items: { control: 'number', label: 'Residual Gain', min: -1, max: 1, step: 0.01, unit: '', scale: 'linear' }, description: 'Residual routing matrix: 256 linear gains, row-major 16x16, entry out * 16 + in feeds output Ch out+1 from input component Ch in+1; missing entries are 0.' }
    }),
    SpeakerDistortionCorrectionPlugin: Object.freeze({
        fl: { control: 'select', label: 'Filter Length', options: [{ value: 'Short', label: 'Short' }, { value: 'Long', label: 'Long' }] }
    }),
    SpeakerVirtualizerPlugin: Object.freeze({
        ly: { control: 'select', label: 'Layout', options: Object.keys(SPEAKER_VIRTUALIZER_LAYOUTS).map(value => ({ value, label: value })), description: 'Virtual speaker arrangement. Multi-channel layouts require enough Output Channels, process all layout channels, and write the binaural result to Ch 1 and 2.' },
        su: { control: 'select', label: 'Surround Angle', options: SURROUND_ANGLES.map(value => ({ value, label: `${value}°` })), description: 'Horizontal angle of the surround speakers. The effect ignores it in 2.0; set it explicitly with Layout when needed.' },
        ra: { control: 'select', label: 'Rear Angle', options: REAR_ANGLES.map(value => ({ value, label: `${value}°` })), description: 'Horizontal angle of the rear speakers in 7.1 and 9.1 layouts.' },
        ha: { control: 'select', label: 'Height Angle', options: HEIGHT_ANGLES.map(value => ({ value, label: `+${value}°` })), description: 'Elevation above ear level of the height speakers in layouts with height channels.' },
        lg: { control: 'number', label: 'LFE Gain', min: -24, max: 24, step: 0.1, unit: 'dB', scale: 'linear', description: 'Gain applied to the LFE signal added equally to both ears. The effect adds no automatic +10 dB boost.' },
        fd: { format: 'internal', label: 'Filter Delay', description: 'Derived from the processing sample rate and ignored when set.' }
    }),
    SpectrogramPlugin: Object.freeze({
        pt: { control: 'number', label: 'Points', min: 8, max: 14, step: 1, unit: 'log2 FFT size', scale: 'linear', integer: true, description: 'FFT size exponent: the analysis uses 2^pt points (256 to 16384).' },
        hq: { control: 'checkbox', label: 'Log (HQ)', description: 'Mirrors sc === "log-hq"; ignored when sc is sent in the same change.' }
    }),
    SpectrumAnalyzerPlugin: Object.freeze({
        pt: { control: 'number', label: 'Points', min: 8, max: 14, step: 1, unit: 'log2 FFT size', scale: 'linear', integer: true, description: 'FFT size exponent: the analysis uses 2^pt points (256 to 16384).' },
        hq: { control: 'checkbox', label: 'Log (HQ)', description: 'Mirrors sc === "log-hq"; ignored when sc is sent in the same change.' }
    }),
    StereoMeterPlugin: Object.freeze({
        wt: { control: 'number', label: 'Window', min: 0.01, max: 1, step: 0.001, unit: 's', scale: 'log' },
        dc: { control: 'number', label: 'Decay', min: 1, max: 1000, step: 1, unit: 'ms', scale: 'log' },
        gn: { control: 'number', label: 'Gain', min: 0, max: 24, step: 1, unit: 'dB', scale: 'linear' }
    })
});
