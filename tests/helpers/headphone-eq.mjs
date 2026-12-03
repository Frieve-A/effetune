import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { designRoomEq } from '../../js/room-eq/design-core.js';
import { buildIrAssetPayload, IR_ASSET_TOPOLOGY } from '../../js/ir-library/ir-asset-payload.js';
import { estimateIrKernelCommitFootprint, selectedIrChannelCount } from '../../js/ir-library/ir-plugin-contract.js';

const sources = ['plugins/plugin-base.js', 'plugins/fir-asset-eq.js', 'plugins/eq/headphone_eq.js']
  .map(path => [path, readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')]);

export function loadHeadphoneEqPlugin(globals = {}) {
  const context = vm.createContext({
    window: {}, document: {}, MutationObserver: class { observe() {} disconnect() {} },
    ArrayBuffer, Float32Array, DataView, console, setTimeout, clearTimeout, URL, TextEncoder,
    crypto: globalThis.crypto, ...globals
  });
  context.window.window = context.window;
  for (const [filename, source] of sources) vm.runInContext(source, context, { filename });
  return context.window.HeadphoneEQPlugin;
}

// Run the worker's design and payload construction in Node. Call _designAndStage()
// explicitly so a selection and its asset can be checked without a debounce timer.
export function createHeadphoneEqForDesign(Plugin = loadHeadphoneEqPlugin()) {
  const plugin = new Plugin();
  plugin._scheduleDesign = () => {};
  plugin._getRuntime = async () => ({
    selectedIrChannelCount, estimateIrKernelCommitFootprint, IR_ASSET_TOPOLOGY,
    createRoomEqDesigner: () => ({
      design(config, sources) {
        const result = designRoomEq({ config, sources });
        const payload = buildIrAssetPayload({
          channels: result.channels, sampleRate: config.sampleRate, topology: IR_ASSET_TOPOLOGY.mono
        });
        return { ...result, payload };
      },
      close() {}
    })
  });
  return plugin;
}
