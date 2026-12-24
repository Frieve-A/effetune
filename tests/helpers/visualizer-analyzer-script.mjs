import { readFileSync } from 'node:fs';
import { TelemetryFrameType } from '../../js/audio/telemetry-hub.js';

const exposeModules = files => files.map(file => {
  const source = readFileSync(new URL(`../../js/visualizer/${file}.js`, import.meta.url), 'utf8');
  const names = [...source.matchAll(/^export (?:class|const|function) (\w+)/gm)].map(match => match[1]);
  return `Object.assign(window, (() => { ${source.replace(/^import [^;]*;\r?\n/gm, '').replace(/\bexport /g, '')}
return { ${names.join(', ')} }; })());`;
}).join('\n');

// Classic-script fixtures must register the adapter's display classes before it initializes.
export const analyzerDisplayDependencies = `window.TelemetryFrameType = ${JSON.stringify(TelemetryFrameType)};\n`
  + exposeModules(['visualizer-midi', 'visualizer-drums', 'visualizer-live-staff', 'visualizer-note-text']);

// visualizer-model reads the 3D declarations while it loads, so these come before it.
export const visualizer3dDependencies = exposeModules([
  'visualizer-3d-types', 'visualizer-3d-math', 'visualizer-gl', 'visualizer-gl-parts', 'visualizer-3d-field',
  'visualizer-3d-feeds', 'visualizer-3d-chroma', 'visualizer-3d-rhythm', 'visualizer-3d-tonnetz', 'visualizer-3d-display'
]);
