/**
 * HistoryManager - Handles undo/redo functionality and state management
 */
import { applySerializedState, omitStateBody } from '../../utils/serialization-utils.js';

export class HistoryManager {
    /**
     * Create a new HistoryManager instance
     * @param {Object} pipelineManager - The pipeline manager instance
     */
    constructor(pipelineManager) {
        this.pipelineManager = pipelineManager;
        this.audioManager = pipelineManager.audioManager;
        
        // Undo/Redo history
        this.history = [];
        this.historyIndex = -1;
        this.maxHistorySize = 100;
        this.historySuppressionDepth = 0;
        this.activeOperationToken = null;
        this.activeOperationOwnerIndex = -1;
        this.activeOperationBaseState = null;
        this.activeOperationRedo = null;
        this.activeOperationShiftedStates = [];
    }

    get isHistorySuppressed() {
        return this.historySuppressionDepth > 0;
    }

    isOperationActive(token) {
        return token !== null && token !== undefined && token === this.activeOperationToken;
    }

    beginOperation(token) {
        if (token === null || token === undefined) return;
        if (this.activeOperationToken === token) return;
        this.endOperation();
        this.activeOperationToken = token;
        this.activeOperationBaseState = this.history[this.historyIndex] || null;
        this.activeOperationRedo = this.history.slice(this.historyIndex + 1);
    }

    endOperation(token) {
        if (token !== undefined && token !== this.activeOperationToken) return;
        this.activeOperationToken = null;
        this.activeOperationOwnerIndex = -1;
        this.activeOperationBaseState = null;
        this.activeOperationRedo = null;
        this.activeOperationShiftedStates = [];
    }

    withHistorySuppressed(callback, { preserveOperation = false } = {}) {
        if (!this.isHistorySuppressed && !preserveOperation) this.endOperation();
        this.historySuppressionDepth++;
        try {
            if (this.historySuppressionDepth === 1 && this.audioManager.batchPipelineMutations) {
                return this.audioManager.batchPipelineMutations(callback);
            }
            return callback();
        } finally {
            this.historySuppressionDepth--;
        }
    }

    serializePlugin(plugin) {
        // Undo copies keep only the hosted plug-in body hash; the plug-in restores the body from it.
        return omitStateBody(this.pipelineManager.core.getSerializablePluginState(plugin, true, false, false));
    }

    createSnapshot() {
        return {
            pipelineA: this.audioManager.pipelineA.map(plugin => this.serializePlugin(plugin)),
            pipelineB: this.audioManager.pipelineB ? this.audioManager.pipelineB.map(plugin =>
                this.serializePlugin(plugin)
            ) : null,
            currentPipeline: this.audioManager.currentPipeline
        };
    }

    matchesRecordedPluginState(plugin) {
        const recorded = this.history[this.historyIndex];
        if (!recorded) return false;
        for (const [pipeline, recordedPipeline] of [
            [this.audioManager.pipelineA, recorded.pipelineA],
            [this.audioManager.pipelineB, recorded.pipelineB]
        ]) {
            const index = pipeline?.indexOf(plugin) ?? -1;
            if (index >= 0) {
                return this.statesEqual(this.serializePlugin(plugin), recordedPipeline?.[index] ?? null);
            }
        }
        return false;
    }

    get canUndo() {
        if (this.audioManager.isAndroid) return this.audioManager.snapshot?.canUndo === true;
        return this.historyIndex > 0;
    }

    get canRedo() {
        if (this.audioManager.isAndroid) return this.audioManager.snapshot?.canRedo === true;
        return this.historyIndex < this.history.length - 1;
    }

    updateEditButtons() {
        globalThis.window?.uiManager?.updateEditButtons?.();
    }

    statesEqual(left, right) {
        return left === right || (left !== null && right !== null &&
            JSON.stringify(left) === JSON.stringify(right));
    }

    appendState(state) {
        if (this.historyIndex < this.history.length - 1) {
            this.history = this.history.slice(0, this.historyIndex + 1);
        }
        this.history.push(state);
        this.historyIndex = this.history.length - 1;

        if (this.history.length > this.maxHistorySize) {
            const shiftedState = this.history.shift();
            if (this.activeOperationToken !== null) {
                this.activeOperationShiftedStates.push(shiftedState);
            }
            this.historyIndex--;
            if (this.activeOperationOwnerIndex >= 0) {
                this.activeOperationOwnerIndex--;
                if (this.activeOperationOwnerIndex < 0) this.endOperation();
            }
        }
        this.updateEditButtons();
    }

    /**
     * Save current pipeline state to history
     */
    saveState({ operationToken, uiOnly = false } = {}) {
        if (this.isHistorySuppressed) return;
        if (uiOnly) this.audioManager.savePipelineUIState?.();
        if (operationToken === undefined) {
            this.endOperation();
        } else if (operationToken !== this.activeOperationToken) {
            return;
        }
        const state = this.createSnapshot();
        const activeState = this.history[this.historyIndex] || null;
        // The fresh snapshot is compared up to twice; serialize it only once.
        // Stored states are serialized on every comparison because snapshots
        // are shallow and may share nested values with live plugin state.
        let stateJson;
        const equalsState = other => other !== null &&
            JSON.stringify(other) === (stateJson ??= JSON.stringify(state));

        if (operationToken !== undefined &&
            equalsState(this.activeOperationBaseState)) {
            if (this.activeOperationOwnerIndex === this.historyIndex &&
                this.activeOperationOwnerIndex >= 0) {
                this.history.splice(this.activeOperationOwnerIndex, 1, ...this.activeOperationRedo);
                this.historyIndex--;
                if (this.activeOperationShiftedStates.length > 0) {
                    this.history.unshift(...this.activeOperationShiftedStates);
                    this.historyIndex += this.activeOperationShiftedStates.length;
                    this.activeOperationShiftedStates = [];
                }
                this.activeOperationOwnerIndex = -1;
                this.updateEditButtons();
            }
            return;
        }

        if (equalsState(activeState)) return;

        if (operationToken !== undefined &&
            this.activeOperationOwnerIndex === this.historyIndex &&
            this.activeOperationOwnerIndex >= 0) {
            this.history[this.activeOperationOwnerIndex] = state;
            return;
        }

        this.appendState(state);
        if (operationToken !== undefined && this.activeOperationToken === operationToken) {
            this.activeOperationOwnerIndex = this.historyIndex;
        }
    }

    /**
     * Record a plugin update made outside a UI parameter operation.
     * The update is recorded only when the updating plugin's own state differs
     * from the recorded state. Otherwise plugin-internal asynchronous updates
     * (e.g. a Room EQ design or IR load after a preset load or undo) would
     * record unrelated unrecorded changes such as timer automation, adding
     * history entries and discarding the redo stack.
     */
    saveStateAtomicallyIfChanged(plugin) {
        if (this.isHistorySuppressed) return false;
        if (plugin && this.matchesRecordedPluginState(plugin)) return false;

        const state = this.createSnapshot();
        if (this.statesEqual(state, this.history[this.historyIndex] || null)) return false;

        this.endOperation();
        this.appendState(state);
        return true;
    }
    
    /**
     * Undo the last operation
     */
    undo() {
        if (this.audioManager.isAndroid) return this.audioManager.nativePipelineCommand('undo');
        this.endOperation();
        if (this.historyIndex <= 0) {
            return; // Nothing to undo
        }
        
        this.historyIndex--;
        this.updateEditButtons();
        this.loadStateFromHistory();
    }
    
    /**
     * Redo the last undone operation
     */
    redo() {
        if (this.audioManager.isAndroid) return this.audioManager.nativePipelineCommand('redo');
        this.endOperation();
        if (this.historyIndex >= this.history.length - 1) {
            return; // Nothing to redo
        }
        
        // State must exist to perform redo
        if (!this.history[this.historyIndex + 1]) {
            return;
        }
        
        this.historyIndex++;
        this.updateEditButtons();
        this.loadStateFromHistory();
    }
    
    /**
     * Load a state from history
     */
    loadStateFromHistory() {
        return this.withHistorySuppressed(() => {
            const state = this.history[this.historyIndex];
            if (!state) {
                return;
            }
            
            // Handle new dual pipeline format
            if (state.pipelineA && state.pipelineB !== undefined) {
                // Clean up existing plugins before removing them
                this.audioManager.pipelineA.forEach(plugin => {
                    if (typeof plugin.cleanup === 'function') {
                        plugin.cleanup();
                    }
                });
                if (this.audioManager.pipelineB) {
                    this.audioManager.pipelineB.forEach(plugin => {
                        if (typeof plugin.cleanup === 'function') {
                            plugin.cleanup();
                        }
                    });
                }
                
                // Clear pipelines and expanded plugins
                this.audioManager.pipelineA.length = 0;
                if (this.audioManager.pipelineB) {
                    this.audioManager.pipelineB.length = 0;
                }
                this.pipelineManager.expandedPlugins.clear();
                
                // Load pipeline A
                state.pipelineA.forEach(pluginState => {
                    const plugin = this.pipelineManager.pluginManager.createPlugin(pluginState.nm);
                    if (plugin) {
                        applySerializedState(plugin, pluginState);
                        this.audioManager.pipelineA.push(plugin);
                        this.pipelineManager.expandedPlugins.add(plugin);
                    }
                });
                
                // Load pipeline B if it exists
                if (state.pipelineB) {
                    this.audioManager.pipelineB = [];
                    state.pipelineB.forEach(pluginState => {
                        const plugin = this.pipelineManager.pluginManager.createPlugin(pluginState.nm);
                        if (plugin) {
                            applySerializedState(plugin, pluginState);
                            this.audioManager.pipelineB.push(plugin);
                            // Preserve expanded state for pipeline B plugins
                            this.pipelineManager.expandedPlugins.add(plugin);
                        }
                    });
                } else {
                    this.audioManager.pipelineB = null;
                }
                
                // Set current pipeline directly without triggering saveState
                this.audioManager.currentPipeline = state.currentPipeline || 'A';
                this.audioManager.pipeline = this.audioManager.getCurrentPipeline();
                
                // Rebuild audio pipeline if worklet is initialized
                if (this.audioManager.workletNode) {
                    this.audioManager.rebuildPipeline();
                }
                
                // Dispatch event for UI updates
                this.audioManager.dispatchEvent('pipelineChanged', { pipeline: this.audioManager.currentPipeline });
                
            } else {
                // Handle old single pipeline format (backward compatibility)
                // Clean up existing plugins before removing them
                this.audioManager.pipeline.forEach(plugin => {
                    if (typeof plugin.cleanup === 'function') {
                        plugin.cleanup();
                    }
                });
                
                // Clear current pipeline and expanded plugins
                this.audioManager.pipeline.length = 0;
                this.pipelineManager.expandedPlugins.clear();
                
                // Load plugins from state
                state.forEach(pluginState => {
                    const plugin = this.pipelineManager.pluginManager.createPlugin(pluginState.nm);
                    if (plugin) {
                        applySerializedState(plugin, pluginState);
                        this.audioManager.pipeline.push(plugin);
                        this.pipelineManager.expandedPlugins.add(plugin);
                    }
                });
            }
            
            // Update UI with force rebuild flag
            this.pipelineManager.core.updatePipelineUI(true);
            
            // Update worklet directly without rebuilding pipeline
            this.pipelineManager.core.updateWorkletPlugins();
            
            // Update pipeline toggle button to reflect current pipeline
            if (window.uiManager) {
                window.uiManager.updatePipelineToggleButton();
            }
            
            // Ensure master bypass is OFF after loading state (same as loadPreset)
            this.pipelineManager.core.enabled = true;
            this.audioManager.setMasterBypass(false);
            const masterToggle = document.querySelector('.toggle-button.master-toggle');
            if (masterToggle) {
                masterToggle.classList.remove('off');
            }
            this.pipelineManager.core.updateAllPluginDisplayState();
        });
    }
}
