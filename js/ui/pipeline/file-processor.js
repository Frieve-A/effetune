/**
 * FileProcessor - Handles audio file processing, progress UI, and download handling
 */
import {
    getOfflineOutputFormat,
    snapshotOfflineOutputSettings
} from '../../audio/offline-output-settings.js';
import { loadClassicScript } from '../../utils/classic-script-loader.js';
import { isMobileHost, withMobileScreenOn } from '../../mobile/host.js';
import { AndroidDocuments } from '../../android/documents.js';
import { SCORE_EXTENSIONS } from '../../midi/score-file.js';
import { pluginHostFormatsLabel } from '../../native/plugin-host-formats.js';

const OFFLINE_AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', ...SCORE_EXTENSIONS];
const OFFLINE_AUDIO_ACCEPT = OFFLINE_AUDIO_EXTENSIONS.map(ext => `.${ext}`).join(',');
const OFFLINE_AUDIO_EXTENSION_PATTERN = new RegExp(`\\.(${OFFLINE_AUDIO_EXTENSIONS.join('|')})$`, 'i');

function isSupportedOfflineAudioFile(file) {
    return !!(file && OFFLINE_AUDIO_EXTENSION_PATTERN.test(file.name || ''));
}

export class FileProcessor {
    /**
     * Create a new FileProcessor instance
     * @param {Object} pipelineManager - The pipeline manager instance
     */
    constructor(pipelineManager) {
        this.pipelineManager = pipelineManager;
        this.audioManager = pipelineManager.audioManager;

        // Initialize properties
        this.dropArea = null;
        this.downloadContainer = null;
        this._downloadUrl = null;
        this.progressContainer = null;
        this.progressBar = null;
        this.progressText = null;

        // Add a flag to track cancellation
        this.isCancelled = false;
        this.processingPromise = null;
    }

    /**
     * Creates the file drop area and file input element
     * @param {HTMLElement} pipelineElement - The pipeline container element
     */
    createFileDropArea(pipelineElement) {
        // Create file input element
        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = OFFLINE_AUDIO_ACCEPT;
        fileInput.multiple = true;
        fileInput.style.display = 'none';
        document.body.appendChild(fileInput);

        // Create drop area
        const dropArea = document.createElement('div');
        dropArea.className = 'file-drop-area';

        // Check if running in Electron environment
        if (window.electronIntegration && window.electronIntegration.isElectron) {
            // For Electron, only show the link
            const specifyAudioText = window.uiManager && window.uiManager.t ?
                window.uiManager.t('ui.specifyAudioFiles') :
                'Specify the audio files to process using the current effects.';
            const processingText = window.uiManager && window.uiManager.t ?
                window.uiManager.t('ui.processing') :
                'Processing...';
            const cancelText = window.uiManager && window.uiManager.t ?
                window.uiManager.t('ui.cancelButton') :
                'Cancel';

            dropArea.innerHTML = `
                <div class="drop-message">
                    <span class="select-files">${specifyAudioText}</span>
                </div>
                <div class="progress-container" style="display: none;">
                    <div class="progress-bar">
                        <div class="progress"></div>
                    </div>
                <div class="progress-text">${processingText}</div>
                <button class="cancel-button">${cancelText}</button>
            </div>
            `;
        } else {
            // For web app, show both drop area and link
            const dropAudioText = window.uiManager && window.uiManager.t ?
                window.uiManager.t('ui.dropAudioFiles') :
                'Drop audio files here to process with current effects';
            const orText = window.uiManager && window.uiManager.t ?
                window.uiManager.t('ui.orText') :
                'or';
            const selectFilesText = window.uiManager && window.uiManager.t ?
                window.uiManager.t('ui.selectFiles') :
                'specify audio files to process';
            const processingText = window.uiManager && window.uiManager.t ?
                window.uiManager.t('ui.processing') :
                'Processing...';
            const cancelText = window.uiManager && window.uiManager.t ?
                window.uiManager.t('ui.cancelButton') :
                'Cancel';

            dropArea.innerHTML = `
                <div class="drop-message">
                    <span>${dropAudioText}</span>
                    <span class="or-text">${orText}</span>
                    <span class="select-files">${selectFilesText}</span>
                </div>
                <div class="progress-container" style="display: none;">
                    <div class="progress-bar">
                        <div class="progress"></div>
                    </div>
                <div class="progress-text">${processingText}</div>
                <button class="cancel-button">${cancelText}</button>
            </div>
            `;
        }

        // Add click handler for file selection
        const selectFiles = dropArea.querySelector('.select-files');
        selectFiles.addEventListener('click', () => {
            if (this.processingPromise) {
                this.scrollToMobileProgress();
                return;
            }
            fileInput.click();
        });

        // Setup file input change handler
        this.setupFileInputHandlers(fileInput);

        // Create download container inside the drop area
        const downloadContainer = document.createElement('div');
        downloadContainer.className = 'download-container';
        downloadContainer.style.display = 'none';

        // Add download container to drop area
        dropArea.appendChild(downloadContainer);

        // Add drop area to pipeline container
        pipelineElement.appendChild(dropArea);

        // Store references
        this.dropArea = dropArea;
        this.downloadContainer = downloadContainer;
        this.progressContainer = dropArea.querySelector('.progress-container');
        this.progressBar = dropArea.querySelector('.progress');
        this.progressText = dropArea.querySelector('.progress-text');
    }

    /**
     * Sets up handlers for file input element
     * @param {HTMLInputElement} fileInput - The file input element
     */
    setupFileInputHandlers(fileInput) {
        fileInput.addEventListener('change', (e) => this._runSingleFlight(async () => {
            const files = Array.from(e.target.files).filter(isSupportedOfflineAudioFile);
            if (files.length === 0) {
                window.uiManager.setError('error.selectAudioFiles', true);
                return;
            }
            if (!this._confirmPluginHostSkip()) {
                fileInput.value = '';
                return;
            }

            try {
                if (files.length === 1) {
                    this.showProgress();
                    await this._processSingleFile(files[0]);
                } else {
                    // For multiple files, request output location BEFORE any async processing
                    // to maintain user gesture context required by File System Access API
                    await this._processMultipleFiles(files);
                }
            } catch (error) {
                window.uiManager.setError('error.failedToProcessAudioFiles', true,
                    { errorMessage: this._processingErrorMessage(error) });
            } finally {
                this.hideProgress();
                fileInput.value = '';
            }
        }, () => {
            fileInput.value = '';
        }));
    }

    // The confirmation is synchronous so the gesture still opens the output picker.
    _confirmPluginHostSkip() {
        return window.HostedPlugin?.confirmFileProcessing(this.audioManager.pipeline) ?? true;
    }

    _runSingleFlight(operation, onBusy = null) {
        if (this.processingPromise) {
            onBusy?.();
            return false;
        }

        const processingPromise = (async () => {
            try {
                return await withMobileScreenOn(operation);
            } finally {
                if (this.processingPromise === processingPromise) {
                    this.processingPromise = null;
                }
            }
        })();
        this.processingPromise = processingPromise;
        return processingPromise;
    }

    /**
     * Sets up file drag and drop handlers
     *
     * IMPORTANT DRAG & DROP BEHAVIOR NOTES:
     * --------------------------------------
     * 1. This handler is specifically for the file-drop-area element and should ONLY process audio files.
     * 2. Preset files (.effetune_preset) should NOT be processed by this handler - they should be ignored
     *    and allowed to bubble up to the global document handler in ui-event-handler.js.
     * 3. When audio files are dragged over the file-drop-area:
     *    - The file-drop-area should show the 'drag-active' class
     *    - The body's 'drag-over' class should be removed
     * 4. When preset files are dragged over the file-drop-area:
     *    - The file-drop-area should NOT show any visual feedback
     *    - The event should be prevented but allowed to bubble up
     * 5. When audio files are dropped on the file-drop-area:
     *    - They should be processed for offline processing (not played in the Player)
     * 6. When preset files are dropped on the file-drop-area:
     *    - They should be handled by the global document handler for preset loading
     *
     * DO NOT MODIFY THIS BEHAVIOR without thorough testing of all drag & drop scenarios!
     */
    setupFileDropHandlers() {
        // Handle file drag and drop for audio files only
        this.dropArea.addEventListener('dragenter', (e) => {
            // Skip in Electron environment
            if (window.electronIntegration && window.electronIntegration.isElectron) {
                return;
            }
            if (this.processingPromise) {
                if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
                this.dropArea.classList.remove('drag-active');
                document.body.classList.remove('drag-over');
                return;
            }

            // Only handle audio files
            if (e.dataTransfer && e.dataTransfer.types && e.dataTransfer.types.includes('Files')) {
                const items = Array.from(e.dataTransfer.items);

                // Check for preset files first
                const hasPresetFiles = items.some(item => {
                    if (item.kind === 'file') {
                        const file = item.getAsFile();
                        if (file && file.name.toLowerCase().endsWith('.effetune_preset')) {
                            return true;
                        }
                    }
                    return false;
                });

                // If preset files are detected, don't add drag-active class
                if (hasPresetFiles) {
                    // Prevent default to avoid browser opening the file
                    e.preventDefault();
                    return;
                }

                // Check for audio files by MIME type or file extension
                const hasAudioFiles = items.some(item => {
                    if (item.kind !== 'file') return false;

                    // Check by file extension because supported decode formats are explicit.
                    const file = item.getAsFile();
                    return isSupportedOfflineAudioFile(file);
                });

                if (hasAudioFiles) {
                    e.preventDefault();
                    this.dropArea.classList.add('drag-active');
                }
            }
        }, { passive: false });

        this.dropArea.addEventListener('dragover', (e) => {
            // Skip in Electron environment
            if (window.electronIntegration && window.electronIntegration.isElectron) {
                return;
            }
            if (this.processingPromise) {
                if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
                this.dropArea.classList.remove('drag-active');
                document.body.classList.remove('drag-over');
                return;
            }

            // Only handle audio files
            if (e.dataTransfer && e.dataTransfer.types && e.dataTransfer.types.includes('Files')) {
                // Check for preset files first
                const hasPresetFiles = Array.from(e.dataTransfer.items).some(item => {
                    if (item.kind === 'file') {
                        const file = item.getAsFile();
                        if (file && file.name.toLowerCase().endsWith('.effetune_preset')) {
                            return true;
                        }
                    }
                    return false;
                });

                // If preset files are detected, don't add drag-active class
                if (hasPresetFiles) {
                    // Prevent default to avoid browser opening the file
                    e.preventDefault();
                    return;
                }

                const hasAudioFiles = Array.from(e.dataTransfer.items).some(item => {
                    if (item.kind !== 'file') return false;
                    return isSupportedOfflineAudioFile(item.getAsFile());
                });

                if (!hasAudioFiles) {
                    this.dropArea.classList.remove('drag-active');
                    return;
                }

                // For supported audio files, add drag-active class
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                this.dropArea.classList.add('drag-active');

                // Remove drag-over class from body when over drop area
                document.body.classList.remove('drag-over');

            }
        }, { passive: false });

        this.dropArea.addEventListener('dragleave', (e) => {
            // Only remove drag-active if the mouse actually left the drop area
            // Check if the related target is outside the drop area
            if (!this.dropArea.contains(e.relatedTarget)) {
                this.dropArea.classList.remove('drag-active');
            }
        }, false);

        this.dropArea.addEventListener('drop', async (e) => {
            // Skip in Electron environment
            if (window.electronIntegration && window.electronIntegration.isElectron) {
                // Just remove any active classes that might have been applied
                this.dropArea.classList.remove('drag-active');
                return;
            }

            // Check if this is a file drop
            if (!e.dataTransfer || !e.dataTransfer.types || !e.dataTransfer.types.includes('Files')) {
                return;
            }

            // Always prevent default to avoid browser opening the file
            e.preventDefault();

            // Get all dropped files
            const allFiles = Array.from(e.dataTransfer.files);

            // Check for preset files
            const presetFiles = allFiles.filter(file =>
                file.name.toLowerCase().endsWith('.effetune_preset')
            );

            // Check for audio files
            const audioFiles = allFiles.filter(isSupportedOfflineAudioFile);


            // If there are preset files, let them be handled by the global handler
            if (presetFiles.length > 0) {
                // Remove drag active class
                this.dropArea.classList.remove('drag-active');
                // Don't call e.stopPropagation() to allow event to bubble up to document handler
                return;
            }

            if (this.processingPromise && audioFiles.length > 0) {
                e.stopPropagation();
                this.dropArea.classList.remove('drag-active');
                return;
            }

            // Handle audio files
            if (audioFiles.length > 0) {
                e.preventDefault();
                e.stopPropagation();

                // Ensure insertion indicator is hidden for file drops
                this.pipelineManager.pluginListManager.getInsertionIndicator().style.display = 'none';

                // Process audio files
                this.processDroppedAudioFiles(audioFiles);

                // Remove drag active class
                this.dropArea.classList.remove('drag-active');
            } else {
                // No audio or preset files
                this.dropArea.classList.remove('drag-active');
            }
        }, { passive: false });
    }

    scrollToMobileProgress() {
        if (isMobileHost() && document.body.classList.contains('layout-mobile')) {
            this.dropArea.scrollIntoView({ block: 'center', behavior: 'instant' });
        }
    }

    /**
     * Show progress UI
     */
    showProgress() {
        this.offlineTailLimitReached = false;
        this.offlineTailLimitSeconds = null;
        this.offlinePluginHostSkipped = false;
        // Reset cancellation flag
        this.isCancelled = false;

        this.dropArea.classList.add('file-processing-active');
        this.progressContainer.style.display = 'block';
        this.downloadContainer.style.display = 'none';
        this.progressBar.style.width = '0%';

        // Make sure drop message is hidden during processing
        const dropMessage = this.dropArea.querySelector('.drop-message');
        if (dropMessage) {
            dropMessage.style.display = 'none';
        }

        // Add cancel button handler with improved styling and event handling
        const cancelButton = this.progressContainer.querySelector('.cancel-button');

        // Ensure the button is visible and clickable
        cancelButton.style.position = 'relative';
        cancelButton.style.zIndex = '10000';
        cancelButton.style.pointerEvents = 'auto';
        cancelButton.style.cursor = 'pointer';
        cancelButton.disabled = false;

        // Remove any existing click handlers
        cancelButton.removeEventListener('click', this._cancelHandler);

        // Create a new handler and store a reference to it
        this._cancelHandler = () => {
            if (this.isCancelled) return;

            // Set both flags to ensure cancellation
            this.isCancelled = true;
            if (this.audioManager) {
                if (typeof this.audioManager.cancelProcessing === 'function') {
                    this.audioManager.cancelProcessing();
                } else {
                    this.audioManager.isCancelled = true;
                }
            }

            cancelButton.disabled = true;
            cancelButton.style.pointerEvents = 'none';
            cancelButton.style.cursor = 'default';
            this.setProgressText(window.uiManager && window.uiManager.t
                ? window.uiManager.t('library.job.cancelling')
                : 'Cancelling...');
        };

        // Add the click handler
        cancelButton.addEventListener('click', this._cancelHandler);
        this.scrollToMobileProgress();
    }

    /**
     * Hide progress UI
     */
    hideProgress() {
        this.progressContainer.style.display = 'none';

        const hasVisibleDownloads = this.downloadContainer &&
            this.downloadContainer.style.display !== 'none' &&
            this.downloadContainer.children.length > 0;
        if (hasVisibleDownloads) {
            this.dropArea.classList.add('file-processing-active');
        } else {
            this.dropArea.classList.remove('file-processing-active');
        }

        // Show drop message again when progress is hidden
        const dropMessage = this.dropArea.querySelector('.drop-message');
        if (dropMessage) {
            dropMessage.style.display = 'block';
        }
    }

    /**
     * Set progress text
     * @param {string} text - The text to display
     */
    setProgressText(text) {
        this.progressText.textContent = text;
    }

    /**
     * Get processed file name
     * @param {string} originalName - The original file name
     * @returns {string} The processed file name
     */
    getProcessedFileName(originalName, extension = 'wav') {
        return originalName.replace(/\.[^/.]+$/, '') + `_effetuned.${extension}`;
    }

    _getOutputSettingsSnapshot() {
        return snapshotOfflineOutputSettings(window.appConfig || {});
    }

    _validateEncodedOutput(output, outputSettings) {
        if (output?.tailLimitReached) {
            this.offlineTailLimitReached = true;
            this.offlineTailLimitSeconds = output.tailLimitSeconds;
        }
        if (output?.pluginHostSkipped) this.offlinePluginHostSkipped = true;
        const definition = getOfflineOutputFormat(outputSettings.format);
        if (!output || !(output.blob instanceof Blob) || output.blob.size === 0 ||
            output.format !== definition.id || output.extension !== definition.extension ||
            output.mimeType !== definition.mimeType || output.blob.type !== definition.mimeType) {
            console.error('Offline output metadata did not match the selected format', {
                selectedFormat: definition.id,
                output
            });
            const error = new Error('Offline output metadata mismatch');
            error.userMessageKey = 'error.offlineOutput.invalidOutput';
            throw error;
        }
        return output;
    }

    /**
     * Creates a progress callback for a file in a batch
     * @param {number} fileIndex - Zero-based index of this file
     * @param {number} totalFiles - Total number of files
     * @returns {Function} Progress callback
     */
    _makeProgressCallback(fileIndex, totalFiles) {
        return (percent) => {
            const totalPercent = (fileIndex + percent / 100) / totalFiles * 100;
            this.progressBar.style.width = `${Math.round(totalPercent)}%`;
            if (window.uiManager && window.uiManager.t) {
                this.setProgressText(window.uiManager.t('status.processingFile', {
                    current: fileIndex + 1,
                    total: totalFiles,
                    percent: Math.round(percent)
                }));
            } else {
                this.setProgressText(`Processing file ${fileIndex + 1}/${totalFiles} (${Math.round(percent)}%)`);
            }
        };
    }

    /**
     * Converts a Blob to a base64 string (without data URL prefix)
     * @param {Blob} blob
     * @returns {Promise<string>}
     */
    _blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    /**
     * Shows a "files saved" confirmation in the download container
     * @param {number} count - Number of files saved
     * @param {string|null} folderPath - Folder path for Electron, null for Web FSA
     */
    _showSavedMessage(count, folderPath) {
        this._clearDownload();

        const msg = document.createElement('div');
        msg.className = 'download-link';

        let text;
        if (folderPath) {
            text = window.uiManager && window.uiManager.t
                ? window.uiManager.t('status.filesSavedToFolder', { count, folder: folderPath })
                : `${count} file(s) saved to ${folderPath}`;
        } else {
            text = window.uiManager && window.uiManager.t
                ? window.uiManager.t('status.filesSaved', { count })
                : `${count} file(s) saved to selected folder`;
        }

        const icon = document.createElement('span');
        icon.className = 'download-icon';
        icon.textContent = '✓';
        const message = document.createElement('span');
        message.className = 'download-text';
        message.textContent = text;
        msg.appendChild(icon);
        msg.appendChild(message);

        const dropMessage = this.dropArea.querySelector('.drop-message');
        if (dropMessage) dropMessage.style.display = 'none';

        this.downloadContainer.appendChild(msg);
        this.showProcessingNotices();
        this.downloadContainer.style.display = 'block';
        this.dropArea.classList.add('file-processing-active');
    }

    /**
     * Processes a single audio file and shows a download link
     * @param {File} file
     */
    async _processSingleFile(file, outputSettings = this._getOutputSettingsSnapshot()) {
        const output = await this.audioManager.processAudioFile(
            file,
            this._makeProgressCallback(0, 1),
            outputSettings
        );
        if (output) {
            this._validateEncodedOutput(output, outputSettings);
            this.progressBar.style.width = '100%';
            this.setProgressText(window.uiManager && window.uiManager.t
                ? window.uiManager.t('status.processingComplete')
                : 'Processing complete');
            this.showDownloadLink(output, file.name);
        } else {
            this.setProgressText(window.uiManager && window.uiManager.t
                ? window.uiManager.t('status.processingCanceled')
                : 'Processing canceled');
        }
    }

    _processingErrorMessage(error) {
        if (typeof error?.userMessageKey === 'string' && window.uiManager?.t) {
            return error.userMessageValues
                ? window.uiManager.t(error.userMessageKey, error.userMessageValues)
                : window.uiManager.t(error.userMessageKey);
        }
        console.error('Offline audio processing failed:', error);
        return this._genericProcessingErrorMessage();
    }

    _genericProcessingErrorMessage() {
        return window.uiManager?.t
            ? window.uiManager.t('error.offlineOutput.invalidOutput')
            : 'Unable to process the audio file.';
    }

    _reportOutputError(context, error) {
        console.error(context, error);
        if (typeof error?.userMessageKey === 'string') {
            window.uiManager.setError(error.userMessageKey, true, error.userMessageValues);
            return;
        }
        window.uiManager.setError('error.offlineOutput.invalidOutput', true);
    }

    /**
     * Dispatches multiple-file processing to the appropriate path:
     * - Electron: folder selection dialog → write each file directly to disk
     * - Web with File System Access API: directory picker → write each file directly to disk
     * - Web fallback: in-memory JSZip → single download link
     *
     * The output location dialog is shown BEFORE showProgress() so that the user
     * gesture context is still active (required by the File System Access API).
     * @param {File[]} files
     */
    async _processMultipleFiles(files, outputSettings = this._getOutputSettingsSnapshot()) {
        if (window.electronIntegration && window.electronIntegration.isElectron) {
            const result = await window.electronAPI.showOpenDialog({
                title: window.uiManager && window.uiManager.t
                    ? window.uiManager.t('ui.selectOutputFolder')
                    : 'Select Output Folder',
                properties: ['openDirectory']
            });
            if (result.canceled || !result.filePaths || result.filePaths.length === 0) return;
            this.showProgress();
            await this._processFilesToElectronFolder(files, result.filePaths[0], outputSettings);

        } else if (isMobileHost()) {
            const documents = new AndroidDocuments();
            let directory;
            try { directory = await documents.pick({ kind: 'tree' }); }
            catch (error) { if (error.name === 'AbortError') return; throw error; }
            this.showProgress();
            await this._processFilesToDirectory(files, async (name, blob) => {
                const file = await documents.bridge.request('documents.create', {
                    uri: directory.uri, name, mimeType: blob.type || 'application/octet-stream'
                });
                try {
                    await documents.write(file.uri, blob, { signal: { throwIfAborted: () => {
                        if (this.isCancelled) throw new DOMException('Processing cancelled', 'AbortError');
                    } } });
                } catch (error) {
                    // Remove only the partial document created by this export.
                    await documents.bridge.request('documents.delete', { uri: file.uri })
                        .catch(deleteError => console.warn('Failed to remove an incomplete export:', deleteError));
                    throw error;
                }
            }, outputSettings);
        } else if ('showDirectoryPicker' in window) {
            let dirHandle;
            try {
                dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
            } catch (err) {
                if (err.name === 'AbortError') return;
                throw err;
            }
            this.showProgress();
            await this._processFilesToFSADirectory(files, dirHandle, outputSettings);

        } else {
            // Fallback: accumulate in memory and bundle as ZIP
            this.showProgress();
            await this._processFilesWithJSZip(files, outputSettings);
        }
    }

    /**
     * Processes files and writes each one directly to a user-chosen folder (Electron path).
     * Only one file's data is in memory at a time.
     * @param {File[]} files
     * @param {string} folderPath
     */
    async _processFilesToElectronFolder(files, folderPath, outputSettings = this._getOutputSettingsSnapshot()) {
        const totalFiles = files.length;
        let savedCount = 0;

        for (let i = 0; i < totalFiles; i++) {
            if (this.isCancelled) break;
            try {
                const output = await this.audioManager.processAudioFile(
                    files[i],
                    this._makeProgressCallback(i, totalFiles),
                    outputSettings
                );
                if (!output) {
                    this.setProgressText(window.uiManager && window.uiManager.t
                        ? window.uiManager.t('status.processingCanceled')
                        : 'Processing canceled');
                    return;
                }
                this._validateEncodedOutput(output, outputSettings);
                const processedName = this.getProcessedFileName(files[i].name, output.extension);
                const filePath = await window.electronAPI.joinPaths(folderPath, processedName);
                const base64data = await this._blobToBase64(output.blob);
                const saveResult = await window.electronAPI.saveFile(filePath, base64data);
                if (saveResult.success) {
                    savedCount++;
                } else {
                    console.error('Failed to save processed audio file:', saveResult.error);
                    window.uiManager.setError('error.failedToProcessFile', true,
                        {
                            fileName: files[i].name,
                            errorMessage: this._genericProcessingErrorMessage()
                        });
                }
            } catch (error) {
                window.uiManager.setError('error.failedToProcessFile', true,
                    { fileName: files[i].name, errorMessage: this._processingErrorMessage(error) });
            }
        }

        this.progressBar.style.width = '100%';
        if (savedCount > 0) {
            this._showSavedMessage(savedCount, folderPath);
        }
    }

    /**
     * Processes files and writes each one directly to a user-chosen directory (Web FSA path).
     * Only one file's data is in memory at a time.
     * @param {File[]} files
     * @param {FileSystemDirectoryHandle} dirHandle
     */
    async _processFilesToFSADirectory(files, dirHandle, outputSettings = this._getOutputSettingsSnapshot()) {
        return this._processFilesToDirectory(files, async (name, blob) => {
            const fileHandle = await dirHandle.getFileHandle(name, { create: true });
            const writable = await fileHandle.createWritable();
            try {
                await writable.write(blob);
                await writable.close();
            } catch (error) {
                await writable.abort?.().catch(abortError => {
                    console.warn('Failed to discard an incomplete offline output write:', abortError);
                });
                throw error;
            }
        }, outputSettings);
    }

    async _processFilesToDirectory(files, writeOutput, outputSettings) {
        const totalFiles = files.length;
        let savedCount = 0;

        for (let i = 0; i < totalFiles; i++) {
            if (this.isCancelled) break;
            try {
                const output = await this.audioManager.processAudioFile(
                    files[i],
                    this._makeProgressCallback(i, totalFiles),
                    outputSettings
                );
                if (!output) {
                    this.setProgressText(window.uiManager && window.uiManager.t
                        ? window.uiManager.t('status.processingCanceled')
                        : 'Processing canceled');
                    return;
                }
                this._validateEncodedOutput(output, outputSettings);
                const processedName = this.getProcessedFileName(files[i].name, output.extension);
                await writeOutput(processedName, output.blob);
                savedCount++;
            } catch (error) {
                window.uiManager.setError('error.failedToProcessFile', true,
                    { fileName: files[i].name, errorMessage: this._processingErrorMessage(error) });
            }
        }

        this.progressBar.style.width = '100%';
        if (savedCount > 0) {
            this._showSavedMessage(savedCount, null);
        }
    }

    /**
     * Processes files and bundles them into a single ZIP download (Web fallback path).
     * Used when the File System Access API is not available.
     * @param {File[]} files
     */
    async _processFilesWithJSZip(files, outputSettings = this._getOutputSettingsSnapshot()) {
        const totalFiles = files.length;
        const processedFiles = [];

        for (let i = 0; i < totalFiles; i++) {
            if (this.isCancelled) break;
            try {
                const output = await this.audioManager.processAudioFile(
                    files[i],
                    this._makeProgressCallback(i, totalFiles),
                    outputSettings
                );
                if (!output) {
                    this.setProgressText(window.uiManager && window.uiManager.t
                        ? window.uiManager.t('status.processingCanceled')
                        : 'Processing canceled');
                    return;
                }
                this._validateEncodedOutput(output, outputSettings);
                processedFiles.push({
                    blob: output.blob,
                    name: this.getProcessedFileName(files[i].name, output.extension)
                });
            } catch (error) {
                window.uiManager.setError('error.failedToProcessFile', true,
                    { fileName: files[i].name, errorMessage: this._processingErrorMessage(error) });
            }
        }

        this.progressBar.style.width = '100%';
        if (processedFiles.length === 0) return;

        this.setProgressText(window.uiManager && window.uiManager.t
            ? window.uiManager.t('status.creatingZipFile')
            : 'Creating zip file...');
        const JSZipClass = window.JSZip || await loadClassicScript(
            'js/vendor/jszip-3.10.2.min.js',
            { globalName: 'JSZip' }
        );
        if (typeof JSZipClass !== 'function') {
            throw new Error('ZIP support is unavailable');
        }
        const zip = new JSZipClass();
        processedFiles.forEach(({ blob, name }) => zip.file(name, blob));
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        if (this.isCancelled) return;
        this.showDownloadLink({
            blob: zipBlob,
            extension: 'zip',
            mimeType: 'application/zip',
            format: 'zip'
        }, 'processed_audio.zip', true);
    }

    /**
     * Show download link
     * @param {Blob} blob - The blob to download
     * @param {string} originalName - The original file name
     * @param {boolean} isZip - Whether the blob is a zip file
     */
    showProcessingNotices() {
        if (this.offlinePluginHostSkipped) {
            const format = pluginHostFormatsLabel(window, this.audioManager.pipeline);
            this._appendProcessingNotice('pluginHost.processing.someSkipped',
                `Some ${format} plug-ins could not be used and were skipped.`, { format });
        }
        if (!this.offlineTailLimitReached) return;
        const notice = this._appendProcessingNotice('sfzPlayer.offlineTailLimit',
            'The maximum ending length was reached. Sound continuing beyond that limit was omitted.');
        if (Number.isFinite(this.offlineTailLimitSeconds)) notice.textContent += ` (${new Intl.NumberFormat(
            window.uiManager?.userLanguage, { style: 'unit', unit: 'second', unitDisplay: 'long' }
        ).format(this.offlineTailLimitSeconds)})`;
    }

    _appendProcessingNotice(key, fallback, values) {
        const notice = document.createElement('div');
        notice.className = 'processing-warning';
        notice.setAttribute('role', 'status');
        const translated = window.uiManager?.t?.(key, values);
        notice.textContent = translated && translated !== key ? translated : fallback;
        this.downloadContainer.appendChild(notice);
        return notice;
    }

    showDownloadLink(output, originalName, isZip = false) {
        if (output instanceof Blob) {
            output = {
                blob: output,
                extension: isZip ? 'zip' : 'wav',
                mimeType: output.type,
                format: isZip ? 'zip' : 'wav'
            };
        }
        const { blob, extension } = output;
        // Create filename based on type
        const filename = isZip ? originalName : this.getProcessedFileName(originalName, extension);

        // Clear previous download links
        this._clearDownload();

        // Create download link
        const downloadLink = document.createElement('a');

        // Check if running in Electron environment
        if (window.electronIntegration && window.electronIntegration.isElectron) {
            // For Electron, use save dialog instead of download
            downloadLink.href = '#';
            downloadLink.className = 'download-link';
            const saveText = window.uiManager && window.uiManager.t ?
                (isZip ? window.uiManager.t('ui.saveMultipleFiles', { size: (blob.size / (1024 * 1024)).toFixed(1) }) :
                window.uiManager.t('ui.saveSingleFile', { size: (blob.size / (1024 * 1024)).toFixed(1) })) :
                `Save ${isZip ? 'processed files' : 'processed file'} (${(blob.size / (1024 * 1024)).toFixed(1)} MB)`;

            downloadLink.innerHTML = `
                <span class="download-icon">⭳</span>
                ${saveText}
            `;

            // Add click handler to show save dialog
            downloadLink.addEventListener('click', async (e) => {
                e.preventDefault();

                let result;
                try {
                    // Show save dialog
                    result = await window.electronAPI.showSaveDialog({
                        title: 'Save Processed Audio',
                        defaultPath: filename,
                        filters: [
                            {
                                name: isZip ? 'ZIP Archive' : getOfflineOutputFormat(output.format).filterLabel,
                                extensions: [isZip ? 'zip' : extension]
                            },
                            { name: 'All Files', extensions: ['*'] }
                        ]
                    });
                } catch (error) {
                    this._reportOutputError('Error opening processed audio save dialog:', error);
                    return;
                }

                if (!result.canceled && result.filePath) {
                    try {
                        // Convert blob to base64 string for IPC transfer
                        const reader = new FileReader();
                        reader.onload = async () => {
                            try {
                                // Get base64 data (remove data URL prefix)
                                const base64data = reader.result.split(',')[1];

                                // Save file using Electron API
                                const saveResult = await window.electronAPI.saveFile(
                                    result.filePath,
                                    base64data
                                );

                                if (saveResult.success) {
                                    window.uiManager.showTransientMessage(
                                        'success.fileSaved',
                                        false,
                                        { filePath: result.filePath },
                                        3000
                                    );
                                } else {
                                    this._reportOutputError(
                                        'Failed to save processed audio file:',
                                        saveResult.error
                                    );
                                }
                            } catch (error) {
                                this._reportOutputError('Error saving processed audio file:', error);
                            }
                        };

                        reader.onerror = (error) => {
                            this._reportOutputError('Error reading processed audio data:', error);
                        };

                        // Start reading the blob as data URL
                        reader.readAsDataURL(blob);
                    } catch (error) {
                        this._reportOutputError('Error preparing processed audio data:', error);
                    }
                }
            });
        } else {
            // For web browser, use standard download
            const downloadUrl = URL.createObjectURL(blob);
            this._downloadUrl = downloadUrl;
            downloadLink.href = downloadUrl;
            downloadLink.download = filename;
            downloadLink.className = 'download-link';
            const downloadText = window.uiManager && window.uiManager.t ?
                (isZip ? window.uiManager.t('ui.downloadMultipleFiles', { size: (blob.size / (1024 * 1024)).toFixed(1) }) :
                window.uiManager.t('ui.downloadSingleFile', { size: (blob.size / (1024 * 1024)).toFixed(1) })) :
                `Download ${isZip ? 'processed files' : 'processed file'} (${(blob.size / (1024 * 1024)).toFixed(1)} MB)`;

            const nativeMobile = isMobileHost();
            const icon = nativeMobile
                ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>'
                : '<span class="download-icon">⭳</span>';
            downloadLink.innerHTML = `
                ${icon}
                ${downloadText}
            `;

            // Clean up object URL when downloaded. Native mobile apps keep it until _clearDownload()
            // so a cancelled save dialog can be retried with the same result.
            if (!nativeMobile) downloadLink.addEventListener('click', () => {
                setTimeout(() => {
                    URL.revokeObjectURL(downloadUrl);
                    if (this._downloadUrl === downloadUrl) this._downloadUrl = null;
                }, 100);
            });
        }

        // Hide drop message when showing download link
        const dropMessage = this.dropArea.querySelector('.drop-message');
        if (dropMessage) {
            dropMessage.style.display = 'none';
        }

        // Add to container
        this.downloadContainer.appendChild(downloadLink);
        this.showProcessingNotices();
        this.downloadContainer.style.display = 'block';
        this.dropArea.classList.add('file-processing-active');
    }

    _clearDownload() {
        if (this._downloadUrl) {
            URL.revokeObjectURL(this._downloadUrl);
            this._downloadUrl = null;
        }
        this.downloadContainer.innerHTML = '';
    }

    /**
     * Process dropped audio files
    * @param {File[]} files - Array of audio files to process
     */
    async processDroppedAudioFiles(files) {
        return this._runSingleFlight(async () => {
            try {
                const audioFiles = Array.from(files || []).filter(isSupportedOfflineAudioFile);
                if (audioFiles.length === 0) {
                    window.uiManager.setError('error.selectAudioFiles', true);
                    return;
                }
                if (!this._confirmPluginHostSkip()) return;

                if (audioFiles.length === 1) {
                    this.showProgress();
                    await this._processSingleFile(audioFiles[0]);
                } else {
                    // For multiple files, request output location BEFORE any async processing
                    // to maintain user gesture context required by File System Access API
                    await this._processMultipleFiles(audioFiles);
                }
            } catch (error) {
                window.uiManager.setError('error.failedToProcessAudioFiles', true,
                    { errorMessage: this._processingErrorMessage(error) });
            } finally {
                this.hideProgress();

                // Ensure drag-active class is removed
                this.dropArea.classList.remove('drag-active');

                // Also remove drag-active class from any other elements
                document.querySelectorAll('.drag-active').forEach(el => {
                    el.classList.remove('drag-active');
                });
            }
        });
    }
}
