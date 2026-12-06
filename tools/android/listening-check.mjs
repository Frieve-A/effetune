import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { analyzeTrial } from './listening-analysis.mjs';
import { generateWavs } from './listening-wav.mjs';

const usage = `Usage from the repository root:
  node tools/android/listening-check.mjs generate <output-directory>
  node tools/android/listening-check.mjs analyze <trial-manifest.json>

generate writes listening-signal.wav and listening-silence.wav without overwriting files.
analyze prints a JSON report. Reported fail and indeterminate verdicts still exit successfully.
See tools/android/listening-check.md for recording instructions and a manifest example.`;

const args = process.argv.slice(2);
const [command, input] = args;
if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(command))) {
    console.log(usage);
} else if (args.length !== 2 || !['generate', 'analyze'].includes(command) || !input.trim()) {
    console.error(usage);
    process.exitCode = 1;
} else {
    const path = resolve(input);
    try {
        if (command === 'generate') {
            await mkdir(path, { recursive: true });
            const signal = join(path, 'listening-signal.wav');
            const silence = join(path, 'listening-silence.wav');
            await generateWavs(signal, silence);
            console.log(`Wrote ${signal}\nWrote ${silence}`);
        } else {
            const report = await analyzeTrial(path);
            console.log(JSON.stringify(report, null, 2));
        }
    } catch (error) {
        const next = command === 'generate'
            ? 'Choose a writable output directory without existing listening WAVs.'
            : 'Check the manifest and its paths. See tools/android/listening-check.md.';
        console.error(`Could not ${command} ${path}. ${error.message}\n${next}`);
        process.exitCode = 1;
    }
}
