import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { builtExecutableDirectory } from '../../tools/audio-engine-session.mjs';

export const auClassId = (...codes) => Buffer.from(codes.join(''), 'ascii').toString('hex').toUpperCase();
export const auFixtureClasses = {
  gain: auClassId('aufx', 'EtGn', 'EtTs'),
  latency: auClassId('aufx', 'EtLt', 'EtTs'),
  instrument: auClassId('aumu', 'EtIn', 'EtTs'),
  fault: auClassId('aufx', 'EtFt', 'EtTs'),
};
export const appleAuClasses = {
  delay: auClassId('aufx', 'dely', 'appl'),
  reverb: auClassId('aufx', 'mrev', 'appl'),
  instrument: auClassId('aumu', 'dls ', 'appl'),
};

export function findBuiltFixture(relativePath) {
  const root = join(builtExecutableDirectory(), 'tests');
  if (!existsSync(root)) return null;
  return readdirSync(root).sort().map(name => join(root, name, relativePath)).find(existsSync) ?? null;
}

export const auRun = process.env.EFFETUNE_TEST_AU_CLASSES ? JSON.parse(process.env.EFFETUNE_TEST_AU_CLASSES) : null;
