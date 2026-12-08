import { createRequire } from 'node:module';
import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeMobileMusicProtocol } from './mobile-music-protocol.mjs';

const require = createRequire(import.meta.url);
const { collectPrecacheUrls } = require('./generate-sw-precache.js');
const root = fileURLToPath(new URL('../', import.meta.url));
const destination = process.env.DERIVED_FILE_DIR
    ? path.join(process.env.DERIVED_FILE_DIR, 'effetune-web-staging') : path.join(root, 'out/ios/web');
const files = new Set(collectPrecacheUrls(root));
// The native host owns updates. A previously cached service worker must never shadow a new app bundle.
files.delete('sw.js');
files.add('features/effetune_bench.html');
for (const directory of ['features/measurement', 'features/room-tuning']) {
    for (const entry of await readdir(path.join(root, directory), { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !/\.(?:html|js|mjs|css|json5?|png|jpe?g|svg|woff2)$/i.test(entry.name)) continue;
        const relative = path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
        if (!relative.split('/').some(part => part.startsWith('.'))) files.add(relative);
    }
}
await rm(destination, { recursive: true, force: true });
for (const relative of [...files].sort()) {
    const target = path.join(destination, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(root, relative), target);
}
await writeMobileMusicProtocol(root, destination);
const { MusicServer, scpd, SOURCE_PROTOCOLS } = require('../electron/network-music-server.cjs');
const description = MusicServer.prototype.description.call({ id: 'DEVICE-UDN', name: 'EffeTune (iOS)' });
await writeFile(path.join(destination, 'ios-upnp.json'), JSON.stringify({
    description, ContentDirectory: scpd('ContentDirectory'), ConnectionManager: scpd('ConnectionManager'), sourceProtocols: SOURCE_PROTOCOLS
}));
console.log(`Bundled ${files.size + 2} web assets for iOS.`);
