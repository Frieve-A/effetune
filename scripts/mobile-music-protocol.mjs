import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MAX_QUEUE } from '../js/network-music/upnp/host-core.js';

export async function writeMobileMusicProtocol(root, destination) {
    const source = await readFile(path.join(root, 'electron/remote-music-dispatcher.cjs'), 'utf8');
    const dependency = "const { MAX_QUEUE } = require('./network-music-host.cjs');";
    const exports = 'module.exports = { MUSIC_OPS, dispatchMusic, projectPlayback, projectBrowse, projectDevices };';
    if (source.split(dependency).length !== 2 || source.split(exports).length !== 2) {
        throw new Error('The shared music dispatcher module boundaries changed. Update the mobile asset adapter.');
    }
    const module = source.replace(dependency, `const MAX_QUEUE = ${MAX_QUEUE};`)
        .replace(exports, 'export { MUSIC_OPS, dispatchMusic, projectPlayback, projectBrowse, projectDevices };');
    await writeFile(path.join(destination, 'js/android/remote-music-protocol.js'), module);
}
