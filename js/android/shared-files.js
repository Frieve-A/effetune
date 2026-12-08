import { finishIOSBrowserDownloadImports } from '../ios/browser-downloads.js';
import { isIOSHost } from '../ios/bridge.js';
import { getMobileBridge, withMobileScreenOn } from '../mobile/host.js';
import { AndroidDocumentFile } from './library-io.js';

export function installAndroidSharedFiles(uiManager, bridge = getMobileBridge()) {
    const receiveBatch = async () => {
        let records = [];
        let failed = false;
        let hasMore = false;
        const ios = isIOSHost();
        try {
            const batch = await bridge.request('documents.takeShared');
            records = batch.files ?? [];
            failed = batch.failed > 0;
            hasMore = batch.hasMore === true;
            const music = [];
            for (const record of records) {
                try {
                    const file = new AndroidDocumentFile(record);
                    if (/\.effetune_backup$/i.test(record.name)) {
                        await uiManager.stateManager.openBackupRestore(file);
                    } else if (/\.effetune_preset$/i.test(record.name)) {
                        if (file.size > 4 * 1024 * 1024) throw new RangeError('Preset too large');
                        await uiManager.loadPreset(JSON.parse(await file.text()));
                    } else {
                        music.push(ios ? file : { uri: record.uri, name: record.name, type: record.mimeType, size: record.size });
                    }
                } catch (error) {
                    failed = true;
                    console.error('Shared document import failed:', error);
                }
            }
            if (music.length) {
                try {
                    if (ios) await uiManager.openWebPlaybackSelection(music, false);
                    else await uiManager.createAudioPlayer(music, false, { waitForLoad: true });
                } catch (error) { if (error?.code !== 'visible-start-required') throw error; }
            }
        } catch (error) {
            failed = true;
            console.error('Shared file import failed:', error);
        } finally {
            if (failed) uiManager.setError('error.sharedFilesUnavailable', true);
            if (ios) {
                await finishIOSBrowserDownloadImports(uiManager, bridge, records)
                    .catch(error => console.warn('Could not finish browser file imports:', error));
            }
        }
        return hasMore;
    };
    const receive = () => withMobileScreenOn(async () => {
        let hasMore;
        do { hasMore = await receiveBatch(); } while (hasMore);
    });
    // A provider may deliver another selection while the previous set is still opening.
    let pending = Promise.resolve();
    const schedule = () => {
        pending = pending.then(receive).catch(error => console.warn('Shared document delivery failed:', error));
    };
    bridge.on('shared-document', schedule);
    schedule();
}
