import { readFileSync } from 'node:fs';
import { TelemetryFrameType } from '../../js/audio/telemetry-hub.js';

// Classic-script fixtures must register the adapter's display classes before it initializes.
export const analyzerDisplayDependencies = `window.TelemetryFrameType = ${JSON.stringify(TelemetryFrameType)};\n` + [
  ['visualizer-midi', 'midiChannelRgb'],
  ['visualizer-drums', 'DrumsDisplay'],
  ['visualizer-live-staff', 'LiveStaffDisplay'],
  ['visualizer-note-text', 'NoteTextDisplay']
].map(([file, name]) => {
  const source = readFileSync(new URL(`../../js/visualizer/${file}.js`, import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/\bexport /g, '');
  return `{ ${source}\nwindow.${name} = ${name}; }`;
}).join('\n');
