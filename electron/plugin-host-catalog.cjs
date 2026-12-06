'use strict';

// The plug-in catalog is owned by the main process (H-7). Module paths never leave it except in
// main's own control frames to the engine (H-8).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const CATALOG_VERSION = 2;
const SCAN_TIMEOUT_MS = 30000;
const SCAN_CONCURRENCY = 4;
const MAX_SCAN_OUTPUT = 256 * 1024;
const SCAN_PIPE_GRACE_MS = 200;
const FAILURE_REASONS = new Set(['crash', 'timeout', 'noClass', 'load']);
const ID_PATTERN = /^[0-9a-f]{24}$/;
const CID_PATTERNS = { vst3: /^[0-9A-F]{32}$/, au: /^[0-9A-F]{24}$/ };

function standardFolders({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'win32') {
    return [
      env.CommonProgramFiles && path.join(env.CommonProgramFiles, 'VST3'),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Common', 'VST3')
    ].filter(Boolean);
  }
  if (platform === 'darwin') return ['/Library/Audio/Plug-Ins/VST3', path.join(home, 'Library/Audio/Plug-Ins/VST3')];
  return [path.join(home, '.vst3'), '/usr/lib/vst3', '/usr/local/lib/vst3'];
}

// The binary inside a bundle tells whether the module changed; the bundle folder itself does not.
function bundleBinary(modulePath, platform, arch) {
  const base = path.basename(modulePath, path.extname(modulePath));
  if (platform === 'win32') return path.join(modulePath, 'Contents', `${arch === 'arm64' ? 'arm64' : 'x86_64'}-win`, `${base}.vst3`);
  if (platform === 'darwin') return path.join(modulePath, 'Contents', 'MacOS', base);
  return path.join(modulePath, 'Contents', `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-linux`, `${base}.so`);
}

const fileId = modulePath => crypto.createHash('sha256').update(modulePath).digest('hex').slice(0, 24);

const validClass = (item, format) => item && typeof item === 'object' && typeof item.cid === 'string' && CID_PATTERNS[format].test(item.cid)
  && typeof item.name === 'string' && typeof item.vendor === 'string' && typeof item.version === 'string'
  && (item.kind === 'fx' || item.kind === 'inst')
  && Array.isArray(item.subCategories) && item.subCategories.every(token => typeof token === 'string');

const pickClass = ({ cid, name, vendor, version, kind, subCategories }) => ({ cid, name, vendor, version, kind, subCategories: [...subCategories] });

function parseScanOutput(text, format) {
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    return { reason: 'crash' };
  }
  if (result?.ok === true && Array.isArray(result.classes) && (format === 'au' || result.classes.length)
      && result.classes.every(item => validClass(item, format))) {
    return { classes: result.classes.map(pickClass) };
  }
  if (result?.ok === false && (result.reason === 'noClass' || result.reason === 'load')) return { reason: result.reason };
  return { reason: 'crash' };
}

const validFailure = failure => failure === null || (FAILURE_REASONS.has(failure?.reason) && Number.isFinite(failure.at));

function validModule(entry) {
  if (!entry || typeof entry.path !== 'string' || !path.isAbsolute(entry.path)) return false;
  if (!Number.isFinite(entry.mtime) || !Number.isFinite(entry.size) || !Array.isArray(entry.classes)) return false;
  return entry.classes.every(item => validClass(item, 'vst3')) && validFailure(entry.failure);
}

class PluginHostCatalog {
  constructor({
    file,
    hostPath,
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    folders = standardFolders({ platform, env }),
    scanTimeoutMs = SCAN_TIMEOUT_MS,
    concurrency = SCAN_CONCURRENCY,
    diagnostic = console.warn,
    now = Date.now
  }) {
    Object.assign(this, { file, hostPath, standard: folders, platform, arch, env, scanTimeoutMs, concurrency, diagnostic, now });
    this.added = [];
    this.entries = new Map();
    this.auEntries = new Map();
    this.listeners = new Set();
    this.children = new Set();
    this.scanning = false;
    this.closed = false;
    this.queue = Promise.resolve();
    this.load();
  }

  load() {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') this.diagnostic('[Plug-in host] The catalog could not be read; starting empty.', error);
      return;
    }
    if (data?.version !== CATALOG_VERSION || !Array.isArray(data.folders) || !Array.isArray(data.modules)
        || !Array.isArray(data.audioUnits)) {
      this.diagnostic('[Plug-in host] The catalog has an unexpected format; starting empty.');
      return;
    }
    this.added = data.folders
      .filter(folder => typeof folder?.id === 'string' && ID_PATTERN.test(folder.id) && typeof folder.path === 'string' && path.isAbsolute(folder.path))
      .map(({ id, path: folder }) => ({ id, path: folder }));
    for (const entry of data.modules.filter(validModule)) {
      this.entries.set(entry.path, { path: entry.path, mtime: entry.mtime, size: entry.size, classes: entry.classes.map(pickClass), failure: entry.failure && { reason: entry.failure.reason, at: entry.failure.at } });
    }
    if (this.platform === 'darwin') {
      for (const item of data.audioUnits) {
        if (validClass(item, 'au') && validFailure(item.failure)) {
          this.auEntries.set(item.cid, { ...pickClass(item), failure: item.failure && { reason: item.failure.reason, at: item.failure.at } });
        }
      }
    }
  }

  save() {
    const data = { version: CATALOG_VERSION, folders: this.added, modules: [...this.entries.values()], audioUnits: [...this.auEntries.values()] };
    const temporary = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(data), { flag: 'wx' });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      this.diagnostic('[Plug-in host] The catalog could not be saved.', error);
    }
  }

  snapshot() {
    const classes = [];
    const seen = new Set();
    const failures = [];
    for (const entry of this.entries.values()) {
      if (entry.failure) {
        // Class IDs let a node show the load failure; the path stays in main (H-8).
        failures.push({ fid: fileId(entry.path), format: 'vst3', file: path.basename(entry.path), reason: entry.failure.reason, at: entry.failure.at,
          cids: entry.classes.map(item => item.cid) });
        continue;
      }
      for (const item of entry.classes) {
        if (seen.has(item.cid)) continue;
        seen.add(item.cid);
        classes.push({ ...item, format: 'vst3' });
      }
    }
    for (const item of this.auEntries.values()) {
      if (item.failure) {
        failures.push({ fid: fileId(item.cid), format: 'au', name: item.name, ...item.failure, cids: [item.cid] });
      } else {
        classes.push({ ...pickClass(item), format: 'au' });
      }
    }
    return {
      classes,
      folders: { standard: [...this.standard], added: this.added.map(({ id, path: label }) => ({ id, label })) },
      failures,
      scanning: this.scanning
    };
  }

  // Classes available to the engine. The first VST 3 module wins a shared ID.
  modules() {
    const modules = [];
    const seen = new Set();
    for (const entry of this.entries.values()) {
      if (entry.failure) continue;
      for (const { cid } of entry.classes) {
        if (seen.has(cid)) continue;
        seen.add(cid);
        modules.push({ cid, format: 'vst3', path: entry.path });
      }
    }
    for (const { cid, failure } of this.auEntries.values()) {
      if (!failure) modules.push({ cid, format: 'au' });
    }
    return modules;
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit() {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.diagnostic('[Plug-in host] A catalog listener failed.', error);
      }
    }
  }

  serialize(task) {
    const run = this.queue.then(() => (this.closed ? { ok: false } : task()));
    this.queue = run.catch(() => {});
    return run;
  }

  rescan() {
    return this.serialize(async () => {
      await this.scanAll(new Set());
      return { ok: true };
    });
  }

  retry(fid) {
    return this.serialize(async () => {
      const entry = [...this.entries.values()].find(candidate => candidate.failure && fileId(candidate.path) === fid);
      const au = !entry && [...this.auEntries.values()].find(item => item.failure && fileId(item.cid) === fid);
      if (!entry && !au) return { ok: false };
      if (au) {
        au.failure = null;
        this.save();
      }
      await this.scanAll(new Set(entry ? [entry.path] : []));
      return { ok: true };
    });
  }

  // A VST 3 failure belongs to the launched module. An Audio Unit failure belongs to its class.
  recordFailure(cid, modulePath, reason) {
    return this.serialize(async () => {
      const entry = modulePath === undefined ? this.auEntries.get(cid) : this.entries.get(modulePath);
      if (!entry || (modulePath !== undefined && !entry.classes.some(item => item.cid === cid))
          || !FAILURE_REASONS.has(reason)) return { ok: false };
      if (entry.failure) return { ok: true };
      entry.failure = { reason, at: this.now() };
      this.save();
      this.emit();
      return { ok: true };
    });
  }

  addFolder(folder) {
    return this.serialize(async () => {
      if (typeof folder !== 'string' || !path.isAbsolute(folder)) return { ok: false };
      const resolved = path.resolve(folder);
      if (![...this.standard, ...this.added.map(item => item.path)].some(known => path.resolve(known) === resolved)) {
        this.added.push({ id: crypto.randomBytes(12).toString('hex'), path: resolved });
      }
      await this.scanAll(new Set());
      return { ok: true };
    });
  }

  removeFolder(id) {
    return this.serialize(async () => {
      const index = this.added.findIndex(folder => folder.id === id);
      if (index < 0) return { ok: false };
      this.added.splice(index, 1);
      await this.scanAll(new Set());
      return { ok: true };
    });
  }

  close() {
    this.closed = true;
    for (const child of this.children) child.kill('SIGKILL');
    this.listeners.clear();
  }

  // Scans new and changed modules, and the ones named in `force`. Unchanged modules, failed ones
  // included, keep their result until their file changes or the user retries them.
  async scanAll(force) {
    if (!fs.existsSync(this.hostPath)) {
      this.diagnostic(`[Plug-in host] The plug-in host is missing: ${this.hostPath}`);
      return;
    }
    this.scanning = true;
    this.emit();
    try {
      const found = await this.discover();
      for (const modulePath of [...this.entries.keys()]) {
        if (!found.has(modulePath)) this.entries.delete(modulePath);
      }
      const pending = [...found].filter(([modulePath, stat]) => {
        const entry = this.entries.get(modulePath);
        return force.has(modulePath) || !entry || entry.mtime !== stat.mtime || entry.size !== stat.size;
      });
      let next = 0;
      const worker = async () => {
        while (next < pending.length && !this.closed) {
          const [modulePath, stat] = pending[next++];
          const result = await this.scanModule(modulePath);
          if (this.closed) return;
          this.entries.set(modulePath, {
            path: modulePath,
            ...stat,
            classes: result.classes || [],
            failure: result.reason ? { reason: result.reason, at: this.now() } : null
          });
          this.emit();
        }
      };
      // The registry enumeration takes one of the same process slots as module scans.
      const scanAudioUnits = this.platform === 'darwin';
      const workers = Array.from({ length: this.concurrency - Number(scanAudioUnits) }, worker);
      if (scanAudioUnits) workers.push(this.scanAudioUnits().then(worker));
      await Promise.all(workers);
      this.entries = new Map([...this.entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      if (!this.closed) this.save();
    } finally {
      this.scanning = false;
      if (!this.closed) this.emit();
    }
  }

  async scanAudioUnits() {
    if (this.closed) return;
    const result = await this.scanHost(['--scan-au'], 'au', 'Audio Units');
    if (this.closed || !result.classes) return;
    this.auEntries = new Map(result.classes.map(item => {
      const previous = this.auEntries.get(item.cid);
      const failure = previous?.version === item.version ? previous.failure : null;
      return [item.cid, { ...item, failure }];
    }));
  }

  async discover() {
    const found = new Map();
    const visited = new Set();
    const walk = async folder => {
      let real;
      try {
        real = await fs.promises.realpath(folder);
      } catch {
        return;
      }
      if (visited.has(real)) return;
      visited.add(real);
      let names;
      try {
        names = await fs.promises.readdir(folder);
      } catch {
        return;
      }
      for (const name of names.sort()) {
        const entryPath = path.join(folder, name);
        let stat;
        try {
          stat = await fs.promises.stat(entryPath);
        } catch {
          continue;
        }
        if (path.extname(name).toLowerCase() === '.vst3') {
          found.set(entryPath, await this.moduleStat(entryPath, stat));
        } else if (stat.isDirectory()) {
          await walk(entryPath);
        }
      }
    };
    for (const folder of [...this.standard, ...this.added.map(item => item.path)]) await walk(folder);
    return found;
  }

  async moduleStat(modulePath, stat) {
    if (stat.isDirectory()) {
      try {
        stat = await fs.promises.stat(bundleBinary(modulePath, this.platform, this.arch));
      } catch {
        // A bundle without the expected binary is still scanned; the host reports why it fails.
      }
    }
    return { mtime: stat.mtimeMs, size: stat.size };
  }

  scanModule(modulePath) {
    return this.scanHost(['--scan', modulePath], 'vst3', modulePath);
  }

  scanHost(args, format, label) {
    return new Promise(resolve => {
      let child;
      try {
        child = spawn(this.hostPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: this.env });
      } catch (error) {
        this.diagnostic('[Plug-in host] The plug-in host could not be started.', error);
        resolve({ reason: 'crash' });
        return;
      }
      this.children.add(child);
      const chunks = [];
      let length = 0;
      let reason = null;
      let detail = '';
      const stop = value => {
        if (!reason) reason = value;
        child.kill('SIGKILL');
      };
      const timer = setTimeout(() => stop('timeout'), this.scanTimeoutMs);
      child.stdout.on('data', chunk => {
        length += chunk.length;
        if (length > MAX_SCAN_OUTPUT) stop('crash');
        else chunks.push(chunk);
      });
      child.stderr.on('data', chunk => {
        detail = (detail + chunk.toString()).slice(-2000);
      });
      let settled = false;
      let exitTimer = null;
      const settle = code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(exitTimer);
        this.children.delete(child);
        const result = reason ? { reason } : code === 0 ? parseScanOutput(Buffer.concat(chunks).toString('utf8'), format) : { reason: 'crash' };
        if (result.reason) this.diagnostic(`[Plug-in host] Scanning ${label} failed (${result.reason}).`, detail.trim());
        resolve(result);
      };
      child.on('error', error => {
        reason = reason || 'crash';
        detail += String(error);
        if (child.pid === undefined) settle(null);
      });
      // 'close' waits for the pipes to end; a helper process inherited from the plug-in can hold them open
      // forever, so after the host exits give the pipes a short grace and then settle regardless.
      child.on('exit', code => {
        exitTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          settle(code);
        }, SCAN_PIPE_GRACE_MS);
      });
      child.on('close', settle);
    });
  }
}

module.exports = { PluginHostCatalog, standardFolders, fileId, CATALOG_VERSION, SCAN_TIMEOUT_MS, MAX_SCAN_OUTPUT };
