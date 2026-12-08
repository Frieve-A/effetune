import { SearchManager } from './plugin-list/search-manager.js';
import { CollapseManager } from './plugin-list/collapse-manager.js';
import { DragDropManager } from './plugin-list/drag-drop-manager.js';
import { PresetManager } from './plugin-list/preset-manager.js';
import { isPluginHostName } from '../native/plugin-host-formats.js';

// One list item per installed class of the requested format, sorted by name.
function hostedListEntries(Hosted, format) {
    if (!Hosted || Hosted.hostUnavailableReason() === 'webOnly') return [];
    return (Hosted.catalog?.classes || []).filter(entry => entry.format === format)
        .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}

// Effect categories before instrument categories. The VST 3 "Other" subcategory comes last in each group.
function compareHostedCategories([a, left], [b, right], format) {
    const instruments = Number(left.instrument) - Number(right.instrument);
    const other = format === 'vst3' ? Number(a.endsWith(': Other')) - Number(b.endsWith(': Other')) : 0;
    return instruments || other || a.localeCompare(b, 'en', { sensitivity: 'base' });
}

export class PluginListManager {
    constructor(pluginManager) {
        this.pluginManager = pluginManager;
        this.pluginList = document.getElementById('pluginList');
        
        // Initialize managers
        this.searchManager = new SearchManager(this);
        this.collapseManager = new CollapseManager(this);
        this.dragDropManager = new DragDropManager(this);
        this.presetManager = new PresetManager(this);
    }
    
    // Delegate to collapse manager
    updateCategoryVisibility(category) {
        return this.collapseManager.updateCategoryVisibility(category);
    }
    
    // Update all categories visibility
    updateAllCategoriesVisibility() {
        return this.collapseManager.updateAllCategoriesVisibility();
    }

    // Delegate to search manager
    switchToTab(tab) {
        return this.searchManager.switchToTab(tab);
    }

    initPluginList() {
        let totalEffects = 0;
        const effectCountDiv = document.createElement('div');
        effectCountDiv.id = 'effectCount';
        effectCountDiv.style.textAlign = 'center';
        effectCountDiv.style.marginTop = '10px';
        effectCountDiv.style.color = 'var(--et-surface-35)';
        effectCountDiv.style.fontSize = '14px';

        // Create content container for grid layout
        const contentContainer = document.createElement('div');
        contentContainer.className = 'plugin-list-content';

        // Create category sections from dynamically loaded categories
        for (const [category, items] of this.listSections()) {
            const effectCount = items.length;
            // Initialize collapsed state if not already set
            if (this.collapseManager.collapsedCategories[category] === undefined) {
                this.collapseManager.collapsedCategories[category] = false; // Default to expanded
            }

            // Create explicit row for the category
            const categoryRow = document.createElement('div');
            categoryRow.className = 'category-row';
            categoryRow.dataset.category = category;

            // Create category title with collapse indicator
            const categoryTitle = document.createElement('h3');
            
            // Create collapse indicator
            const collapseIndicator = document.createElement('span');
            collapseIndicator.className = 'collapse-indicator';
            collapseIndicator.textContent = this.collapseManager.collapsedCategories[category] ? '>' : '⌵';
            collapseIndicator.style.marginRight = '6px';
            collapseIndicator.style.display = 'inline-block';
            collapseIndicator.style.width = '12px';
            
            // Add indicator and text to title
            categoryTitle.appendChild(collapseIndicator);
            categoryTitle.appendChild(document.createTextNode(category));
            
            // Add click event to toggle category
            categoryTitle.addEventListener('click', () => {
                this.collapseManager.toggleCategoryCollapse(category);
            });

            // Create container for plugin items
            const pluginItemsContainer = document.createElement('div');
            pluginItemsContainer.className = 'plugin-category-items';
            
            // Create effect count display for collapsed state
            const effectsCountDisplay = document.createElement('div');
            effectsCountDisplay.className = 'category-effects-count';
            effectsCountDisplay.textContent = `${effectCount} effects`;
            
            // Add title and items containers to the row (in the correct order)
            categoryRow.appendChild(categoryTitle);
            
            // Create a container for the right column content
            const rightColumnContent = document.createElement('div');
            rightColumnContent.className = 'right-column-content';
            
            // Add both the plugin items and effects count to the right column
            rightColumnContent.appendChild(effectsCountDisplay);
            rightColumnContent.appendChild(pluginItemsContainer);
            categoryRow.appendChild(rightColumnContent);
            
            // Set initial visibility based on collapsed state
            if (this.collapseManager.collapsedCategories[category]) {
                pluginItemsContainer.style.display = 'none';
                effectsCountDisplay.style.display = 'block';
            } else {
                pluginItemsContainer.style.display = '';
                effectsCountDisplay.style.display = 'none';
            }

            // Add plugins for this category
            for (const createPlugin of items) {
                const plugin = createPlugin();
                if (!plugin) continue;
                try {
                    pluginItemsContainer.appendChild(this.createPluginItem(plugin));
                } finally {
                    plugin.cleanup();
                }
            }
            
            // Add row to container
            contentContainer.appendChild(categoryRow);
            totalEffects += effectCount;
        }

        // Find existing content container and remove it if it exists
        const existingContent = this.pluginList.querySelector('.plugin-list-content');
        if (existingContent) {
            existingContent.remove();
        }
        this.pluginList.querySelector('#effectCount')?.remove();

        // Add new content while preserving h2
        this.pluginList.appendChild(contentContainer);

        // Add effect count at the end of the list
        effectCountDiv.textContent = `${totalEffects} effects available`;
        this.pluginList.appendChild(effectCountDiv);

        this.loadPluginHostCatalog();
    }

    // [category, plugin factories] in plugins.txt order. A hosted format stands for the
    // categories made from the installed classes; one without classes is left out.
    listSections() {
        const { effectCategories, pluginClasses } = this.pluginManager;
        const sections = [];
        for (const [category, { plugins }] of Object.entries(effectCategories)) {
            if (!isPluginHostName(category)) {
                sections.push([category, plugins.map(name => () => pluginClasses[name] ? new pluginClasses[name]() : null)]);
                continue;
            }
            const Plugin = pluginClasses[category];
            if (!Plugin) continue;
            const groups = new Map();
            for (const entry of hostedListEntries(globalThis.window?.HostedPlugin, Plugin.format)) {
                const listCategory = Plugin.listCategory(entry);
                if (!groups.has(listCategory)) groups.set(listCategory, { instrument: entry.kind === 'inst', factories: [] });
                groups.get(listCategory).factories.push(() => {
                    const plugin = new Plugin();
                    plugin.applyCatalogEntry(entry);
                    return plugin;
                });
            }
            sections.push(...[...groups].sort((a, b) => compareHostedCategories(a, b, Plugin.format))
                .map(([name, group]) => [name, group.factories]));
        }
        return sections;
    }

    // Load the installed classes once and rebuild the list whenever they change.
    async loadPluginHostCatalog() {
        const Hosted = window.HostedPlugin;
        const api = window.electronAPI?.pluginHostV1 ?? window.effetuneIOSPluginHost;
        if (this._pluginHostCatalogRequested || !Hosted || !api || Hosted.hostUnavailableReason() === 'webOnly') return;
        this._pluginHostCatalogRequested = true;
        const apply = catalog => {
            // A scan reports each module as it finishes; wait for the complete result so a
            // partial catalog neither marks unscanned classes missing nor rebuilds the list per module.
            if (catalog?.scanning) return;
            Hosted.catalog = catalog;
            // Other tabs rebuild the effect list from the new catalog when switching back to Effects.
            const { searchManager } = this;
            if (searchManager.currentTab === 'effects') {
                this.initPluginList();
                if (searchManager.searchInput.value) searchManager.applySearchFilter(searchManager.searchInput.value);
            }
            const audioManager = window.audioManager;
            for (const plugin of [...(audioManager?.pipeline || []), ...(audioManager?.pipelineB || [])]) {
                plugin.onPluginHostCatalogChanged?.();
            }
        };
        try {
            api.onCatalogChanged(apply);
            apply(await api.catalog());
        } catch (error) {
            console.warn('[Plug-in host] Could not load the plug-in catalog:', error);
        }
    }

    createPluginItem(plugin) {
        const item = document.createElement('div');
        item.className = 'plugin-item';
        item.draggable = true;
        item.textContent = plugin.displayName ?? plugin.name;
        const aliases = plugin.searchAliases ?? plugin.constructor.searchAliases;
        if (Array.isArray(aliases)) {
            const normalizedAliases = aliases
                .filter(alias => typeof alias === 'string' && alias.trim() !== '')
                .map(alias => alias.trim());
            if (normalizedAliases.length > 0) {
                item.dataset.searchAliases = normalizedAliases.join('\n');
            }
        }
        
        const description = document.createElement('div');
        description.className = 'plugin-description';
        description.textContent = plugin.catalogEntry ? plugin.vd || plugin.name : plugin.description;
        item.appendChild(description);

        this.setupPluginItemEvents(item, plugin);

        return item;
    }

    setupPluginItemEvents(item, plugin) {
        const isMobileLayout = () => window.uiManager?.layoutMode?.isMobile;
        let tapStart = null;
        let suppressNextClick = false;

        // Mouse events
        item.addEventListener('mousedown', (e) => {
            if (e.button !== 0 || isMobileLayout()) return;
            this.dragDropManager.dragMessage.style.display = 'block';
        });

        // Setup tooltip positioning
        const description = item.querySelector('.plugin-description');
        if (description) {
            item.addEventListener('mouseenter', (e) => {
                const rect = item.getBoundingClientRect();
                const pluginList = this.pluginList;
                const pluginListRect = pluginList.getBoundingClientRect();
                
                // Position tooltip to the right of the plugin item
                description.style.left = (rect.right + 10) + 'px';
                description.style.top = rect.top + 'px';
            });
        }

        item.addEventListener('pointerdown', (e) => {
            if (!isMobileLayout()) return;
            suppressNextClick = false;
            tapStart = {
                pointerId: e.pointerId,
                x: e.clientX,
                y: e.clientY
            };
            this.dragDropManager.dragMessage.style.display = 'none';
        });

        item.addEventListener('pointerup', (e) => {
            if (!isMobileLayout() || !tapStart || tapStart.pointerId !== e.pointerId) return;
            const dx = Math.abs(e.clientX - tapStart.x);
            const dy = Math.abs(e.clientY - tapStart.y);
            tapStart = null;
            if (dx > 8 || dy > 8) {
                suppressNextClick = true;
                return;
            }
            e.preventDefault();
            e.stopPropagation();
        });

        item.addEventListener('pointercancel', () => {
            tapStart = null;
        });

        item.addEventListener('click', (e) => {
            if (!isMobileLayout()) return;
            e.preventDefault();
            e.stopPropagation();
            const swiped = suppressNextClick && e.detail !== 0;
            suppressNextClick = false;
            if (swiped) return;
            this.addPluginToPipeline(plugin, { mobile: true });
        });

        // Handle double click to add plugin to pipeline
        item.addEventListener('dblclick', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.addPluginToPipeline(plugin, { mobile: false });
        });

        item.addEventListener('mouseup', () => {
            // Hide message if drag didn't start
            if (!item.matches('.dragging')) {
                this.dragDropManager.dragMessage.style.display = 'none';
            }
        });

        // Set up drag events via drag drop manager
        this.dragDropManager.setupPluginItemDragEvents(item, plugin);
    }

    getListItemInsertionIndex({ mobile = false } = {}) {
        const pipelineManager = window.uiManager?.pipelineManager;
        const pipeline = pipelineManager?.audioManager?.pipeline;
        if (!pipelineManager || !Array.isArray(pipeline)) return null;

        let insertIndex;
        if (pipelineManager.selectedPlugins?.size > 0) {
            const selectedIndexes = Array.from(pipelineManager.selectedPlugins)
                .map(selectedPlugin => pipeline.indexOf(selectedPlugin))
                .filter(index => index >= 0);
            if (selectedIndexes.length > 0) {
                insertIndex = mobile
                    ? Math.max(...selectedIndexes) + 1
                    : Math.min(...selectedIndexes);
            }
        }
        return insertIndex ?? pipeline.length;
    }

    addPluginToPipeline(plugin, { mobile = false } = {}) {
        const newPlugin = this.pluginManager.createPlugin(plugin.name);
        if (!newPlugin) return null;
        if (plugin.catalogEntry) newPlugin.applyCatalogEntry(plugin.catalogEntry);

        const pipelineManager = window.uiManager?.pipelineManager;
        if (!pipelineManager) return null;

        const insertIndex = this.getListItemInsertionIndex({ mobile });
        if (insertIndex === null) return null;

        pipelineManager.audioManager.pipeline.splice(insertIndex, 0, newPlugin);
        pipelineManager.expandedPlugins.add(newPlugin);
        pipelineManager.selectedPlugins.clear();
        pipelineManager.selectedPlugins.add(newPlugin);
        pipelineManager.updateSelectionClasses();
        pipelineManager.core.updateWorkletPlugins();
        pipelineManager.historyManager.saveState();

        requestAnimationFrame(() => {
            if (pipelineManager.core?.updatePipelineUI) {
                pipelineManager.core.updatePipelineUI(true);
            } else {
                console.error('Missing core or updatePipelineUI in addPluginToPipeline callback');
            }
        });

        pipelineManager.updateURL();
        if (mobile) {
            window.uiManager?.mobileNav?.closePluginList();
            window.uiManager?.mobileNav?.setView('effects');
        } else {
            this.collapseManager.checkWindowWidthAndAdjust();
            if (insertIndex === pipelineManager.audioManager.pipeline.length - 1) {
                requestAnimationFrame(() => {
                    window.scrollTo({
                        top: document.body.scrollHeight,
                        behavior: 'smooth'
                    });
                });
            }
        }

        return newPlugin;
    }

    // Delegate preset methods to preset manager
    async initSystemPresetList() {
        return this.presetManager.initSystemPresetList();
    }

    async initUserPresetList() {
        return this.presetManager.initUserPresetList();
    }

    async refreshPresetsIfVisible() {
        return this.presetManager.refreshPresetsIfVisible();
    }

    // Delegate to drag drop manager
    getDragMessage() {
        return this.dragDropManager.getDragMessage();
    }

    getInsertionIndicator() {
        return this.dragDropManager.getInsertionIndicator();
    }

    // Delegate to drag drop manager
    updateInsertionIndicator(clientX, clientY) {
        return this.dragDropManager.updateInsertionIndicator(clientX, clientY);
    }

    findInsertionIndex(clientX, clientY, pipeline) {
        return this.dragDropManager.findInsertionIndex(clientX, clientY, pipeline);
    }

    throttle(func, delay) {
        return this.dragDropManager.throttle(func, delay);
    }

    // Delegate to collapse manager  
    updatePositions() {
        return this.collapseManager.updatePositions();
    }

    checkWindowWidthAndAdjust() {
        return this.collapseManager.checkWindowWidthAndAdjust();
    }

    // Delegate to preset manager
    async initPresetManager() {
        return this.presetManager.initPresetManager();
    }

    // Delegate to preset manager
    async addUserPresetToPipeline(presetName, insertionIndex = null) {
        return this.presetManager.addUserPresetToPipeline(presetName, insertionIndex);
    }
}
