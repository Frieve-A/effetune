import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { bindNumberInput } from '../../js/ui/range-fill.js';
import { IR_ASSET_HEADER_BYTES } from '../../js/ir-library/ir-asset-payload.js';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

function elementStub(tagName = '') {
  return {
    tagName: tagName.toUpperCase(), addEventListener() {}, removeEventListener() {}, appendChild() {},
    append() {}, remove() {}, replaceChildren() {}, setAttribute() {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} }, children: [], dataset: {}, options: [], value: '',
    querySelector() { return null; }, querySelectorAll() { return []; }
  };
}

export async function loadFirPlugin(file, className, globals = {}) {
  const document = {
    body: elementStub(), documentElement: elementStub(), visibilityState: 'visible',
    createElement: elementStub, getElementById() { return null; }, querySelector() { return null; },
    querySelectorAll() { return []; }, addEventListener() {}, removeEventListener() {}
  };
  const sandbox = {
    window: {}, document, console, structuredClone, ArrayBuffer, Float32Array,
    bindEffeTuneNumberInput: bindNumberInput,
    MutationObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    performance: { now: () => 0 }, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    setTimeout, clearTimeout, setInterval, clearInterval, ...globals
  };
  sandbox.window.window = sandbox.window;
  sandbox.window.document = document;
  const context = vm.createContext(sandbox);
  for (const source of ['plugins/plugin-base.js', `plugins/${file}.js`]) {
    const filename = path.join(repoRoot, source);
    vm.runInContext(await fs.readFile(filename, 'utf8'), context, {
      filename, importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
    });
  }
  const Plugin = context.window[className];
  await Plugin.loadDefinition?.();
  return Plugin;
}

export function trueStereoAssetChannels(payload) {
  const frames = new DataView(payload).getUint32(8, true);
  return Array.from({ length: 4 }, (_, index) => new Float32Array(
    payload, IR_ASSET_HEADER_BYTES + index * frames * Float32Array.BYTES_PER_ELEMENT, frames
  ));
}
