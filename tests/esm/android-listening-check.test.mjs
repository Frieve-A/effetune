import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../../tools/android/listening-check.mjs', import.meta.url));
const rate = 48000;

function wav(frames, sample = () => 0) {
    const data = Buffer.alloc(44 + 4 * frames);
    data.write('RIFF');
    data.writeUInt32LE(data.length - 8, 4);
    data.write('WAVEfmt ', 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(2, 22);
    data.writeUInt32LE(rate, 24);
    data.writeUInt32LE(4 * rate, 28);
    data.writeUInt16LE(4, 32);
    data.writeUInt16LE(16, 34);
    data.write('data', 36);
    data.writeUInt32LE(4 * frames, 40);
    for (let frame = 0; frame < frames; frame++) {
        data.writeInt16LE(Math.round(32768 * sample(frame, 0)), 44 + 4 * frame);
        data.writeInt16LE(Math.round(32768 * sample(frame, 1)), 46 + 4 * frame);
    }
    return data;
}

test('the listening CLI reports recorded phone leakage and distinguishes invalid input', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'effetune-listening-cli-'));
    const files = [];
    t.after(async () => {
        await Promise.all(files.map(file => rm(file, { force: true })));
        await rmdir(dir);
    });
    const pulse = rate / 2;
    const pilot = frame => 0.1 * (Math.cos(2 * Math.PI * 850 * frame / rate) + Math.cos(2 * Math.PI * 1350 * frame / rate));
    const write = (name, data) => {
        const file = join(dir, name);
        files.push(file);
        return writeFile(file, data);
    };
    const manifest = {
        scenario: 'pause', route: 'usb', pickup: 'line', selection: 'explicit', surface: 'player',
        recording: 'take.wav', quiet: 'quiet.wav', externalOnly: 'external.wav', phoneOnly: 'phone.wav',
        controls: [{ file: 'control.wav', offsetFrames: 0, jitterFrames: 0 }],
        positiveFrames: { external: [0], phone: [0] }, overloadChecked: { external: true, phone: true },
        backgroundMatched: true, clockErrorFrames: 0,
        events: { start: pulse, resume: rate, routeReady: rate }, routeEvidence: { before: 'DAC', after: 'DAC' }
    };
    await Promise.all([
        write('trial.json', JSON.stringify(manifest)),
        write('broken.json', '{'),
        write('take.wav', wav(2 * rate, (frame, channel) => channel === 1 && frame >= pulse && frame < pulse + rate / 40 ? pilot(frame) / 10 : 0)),
        write('control.wav', wav(2 * rate)),
        write('quiet.wav', wav(rate / 10)),
        write('external.wav', wav(rate / 10, (frame, channel) => channel === 0 ? pilot(frame) : 0)),
        write('phone.wav', wav(rate / 10, (frame, channel) => channel === 1 ? pilot(frame) : 0))
    ]);
    // Run away from the manifest directory to exercise relative WAV path resolution.
    const analyze = file => run(process.execPath, [cli, 'analyze', join(dir, file)], { timeout: 10000, windowsHide: true });
    const { stdout, stderr } = await analyze('trial.json');
    const report = JSON.parse(stdout);
    assert.equal(stderr, '');
    assert.equal(report.status, 'fail');
    assert.equal(report.sampleRate, rate);
    assert.equal(report.checks.phoneLeak.status, 'fail');
    const [from, to] = report.checks.phoneLeak.firstDetection;
    assert.ok(from < pulse + rate / 40 && to > pulse);
    await assert.rejects(analyze('broken.json'), error => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        assert.match(error.stderr, /broken\.json/);
        assert.match(error.stderr, /Check the manifest and its paths/);
        return true;
    });
});
