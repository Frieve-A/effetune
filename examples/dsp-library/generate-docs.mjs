import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const sourceRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(sourceRoot, '..', '..');
const docsDataRoot = path.join(sourceRoot, 'docs');
const bindingCatalogPath = path.join(
  repoRoot, 'dsp', 'bindings', 'generated', 'effects-v1.json'
);
const graphContractPath = path.join(
  repoRoot, 'dsp', 'bindings', 'generated', 'graph-v1.contract.json'
);
const privateCatalogPath = path.join(
  repoRoot, 'dsp', 'bindings', 'generated', 'effects-v1.private.json'
);
const outputRoot = path.join(repoRoot, 'docs', 'dsp');
const githubBlobRoot = 'https://github.com/Frieve-A/effetune/blob/main/';
const safeSlugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const manifestSegmentPattern = /^[A-Za-z0-9._-]+$/;
const publicSegmentPattern = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const docsOverlayFields = Object.freeze([
  'displayName',
  'category',
  'summary',
  'sourceGenerating',
  'slug'
]);
const categoryOrder = Object.freeze([
  'analyzer',
  'basics',
  'delay',
  'dynamics',
  'eq',
  'lo-fi',
  'modulation',
  'resonator',
  'restoration',
  'reverb',
  'saturation',
  'spatial',
  'others'
]);
const publicTelemetryTypes = new Set([
  'AnalogMeter',
  'ChromaSpiral',
  'LevelMeter',
  'NoteSpectrogram',
  'Oscilloscope',
  'PitchMeter',
  'RhythmAnalyzer',
  'Spectrogram',
  'SpectrumAnalyzer',
  'StereoMeter',
  'TonalBalanceEQ',
  'TuningMeter'
]);

function fail(message) {
  throw new Error(message);
}

function read(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function readJson(filePath) {
  try {
    return JSON.parse(read(filePath));
  } catch (error) {
    fail(`${path.relative(repoRoot, filePath)}: ${error.message}`);
  }
}

function containsPath(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative));
}

export function validateManifestRelativePath(
  value,
  label,
  placeholders = []
) {
  if (typeof value !== 'string' || value.length === 0 ||
      value.includes('\\') || path.posix.isAbsolute(value)) {
    fail(`${label} must be a non-empty repository-relative POSIX path.`);
  }
  const allowedPlaceholders = new Set(placeholders);
  for (const segment of value.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      fail(`${label} contains an unsafe path segment.`);
    }
    const placeholder = segment.match(/^\{([^{}]+)\}$/)?.[1];
    if (placeholder) {
      if (!allowedPlaceholders.has(placeholder)) {
        fail(`${label} contains an unsupported {${placeholder}} placeholder.`);
      }
    } else if (!manifestSegmentPattern.test(segment) ||
        segment.includes('{') || segment.includes('}')) {
      fail(`${label} contains an invalid path segment: ${segment}`);
    }
  }
  return value;
}

export function resolveUnderRoot(root, relative, label) {
  validateManifestRelativePath(relative, label);
  const resolved = path.resolve(root, ...relative.split('/'));
  if (!containsPath(root, resolved)) {
    fail(`${label} resolves outside its allowed root.`);
  }
  return resolved;
}

export function validateEffectSlug(slug, label = 'Effect slug') {
  if (typeof slug !== 'string' || !safeSlugPattern.test(slug)) {
    fail(`${label} must use safe lower-kebab-case.`);
  }
  return slug;
}

export function validatePublicRoot(value, label = 'Public root') {
  if (typeof value !== 'string' || !value.startsWith('/') ||
      !value.endsWith('/') || value.includes('\\') ||
      value.includes('#') || value.includes('?')) {
    fail(`${label} must be an absolute, trailing-slash public path.`);
  }
  const segments = value.slice(1, -1).split('/');
  if (segments.length === 0 || segments.some(segment =>
    !publicSegmentPattern.test(segment))) {
    fail(`${label} contains an invalid public path segment.`);
  }
  return value;
}

export function validatePublicPath(
  value,
  label,
  publicRoot,
  placeholders = []
) {
  validatePublicRoot(publicRoot);
  if (typeof value !== 'string' || value.includes('\\') || value.includes('?')) {
    fail(`${label} must be an absolute public path without a query.`);
  }
  const parts = value.split('#');
  if (parts.length > 2 || !parts[0].startsWith(publicRoot)) {
    fail(`${label} must stay under ${publicRoot}.`);
  }
  const pathname = parts[0];
  if (!pathname.startsWith('/') || pathname.includes('//')) {
    fail(`${label} has an invalid public path format.`);
  }
  const allowed = new Set(placeholders);
  if (allowed.size !== placeholders.length ||
      placeholders.some(name => !safeSlugPattern.test(name))) {
    fail(`${label} declares invalid or duplicate placeholders.`);
  }
  const used = new Set();
  const segments = pathname.slice(1).split('/');
  if (segments.at(-1) === '') segments.pop();
  for (const segment of segments) {
    const placeholder = segment.match(/^\{([^{}]+)\}$/)?.[1];
    if (placeholder) {
      if (!allowed.has(placeholder)) {
        fail(`${label} contains an unsupported {${placeholder}} placeholder.`);
      }
      used.add(placeholder);
    } else if (!publicSegmentPattern.test(segment) ||
        segment.includes('{') || segment.includes('}')) {
      fail(`${label} contains an invalid public path segment: ${segment}`);
    }
  }
  if (used.size !== allowed.size) {
    fail(`${label} does not use every declared placeholder.`);
  }
  if (parts.length === 2 &&
      (!parts[1] || !safeSlugPattern.test(parts[1]))) {
    fail(`${label} contains an invalid fragment.`);
  }
  return value;
}

export function expandPublicPath(template, replacements, label = 'Public path') {
  let expanded = template;
  for (const [name, value] of Object.entries(replacements)) {
    const placeholder = `{${name}}`;
    if (!expanded.includes(placeholder) ||
        typeof value !== 'string' || !safeSlugPattern.test(value)) {
      fail(`${label} has an invalid {${name}} replacement.`);
    }
    expanded = expanded.replaceAll(placeholder, value);
  }
  if (/[{}]/.test(expanded)) {
    fail(`${label} has unresolved placeholders.`);
  }
  return expanded;
}

function validateSchemaValue(schema, value, location = '$') {
  if (schema.const !== undefined && value !== schema.const) {
    fail(`${location} must equal ${JSON.stringify(schema.const)}.`);
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      fail(`${location} must be an object.`);
    }
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required)) fail(`${location}.${required} is required.`);
    }
    const properties = schema.properties ?? {};
    for (const [key, child] of Object.entries(value)) {
      const childSchema = properties[key] ??
        (typeof schema.additionalProperties === 'object'
          ? schema.additionalProperties
          : null);
      if (!childSchema) {
        if (schema.additionalProperties === false) {
          fail(`${location}.${key} is not allowed by the docs overlay schema.`);
        }
        continue;
      }
      validateSchemaValue(childSchema, child, `${location}.${key}`);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) fail(`${location} must be an array.`);
    value.forEach((item, index) =>
      validateSchemaValue(schema.items ?? {}, item, `${location}[${index}]`)
    );
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || (schema.minLength && value.length < schema.minLength)) {
      fail(`${location} must be a non-empty string.`);
    }
  } else if (schema.type === 'boolean' && typeof value !== 'boolean') {
    fail(`${location} must be a boolean.`);
  }
}

function slugForType(type) {
  return validateEffectSlug(type
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase(), `Derived slug for ${type}`);
}

function headingSlug(heading) {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function frontMatter(title, permalink, description = '') {
  return [
    '---',
    'layout: dsp',
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(description || title)}`,
    'lang: en',
    `permalink: ${permalink}`,
    '---',
    ''
  ].join('\n');
}

function codeBlock(language, source) {
  return `\`\`\`${language}\n${source.trimEnd()}\n\`\`\``;
}

const nativeDirectDoublePattern = /-direct-double-v[0-9]+$/;

// Counted from the frozen golden sources so that the published verification page
// follows the inventory instead of a hand-maintained literal.
function frozenReferenceOrigin() {
  const privateCatalog = readJson(privateCatalogPath);
  const sources = Object.keys(privateCatalog.frozenGoldenIndexes ?? {});
  if (sources.length === 0) {
    fail('The private catalog must map every effect to a frozen golden index.');
  }
  const counts = {
    javascriptDerived: 0,
    nativeDirectDouble: 0,
    nativeIndependent: 0,
    productionNativePromoted: 0
  };
  for (const source of sources) {
    const schema = readJson(resolveUnderRoot(
      repoRoot, source, `Frozen golden source ${source}`
    ));
    const reference = schema.parityReference ?? null;
    if (reference === null) counts.javascriptDerived++;
    else if (reference === 'production-native-promoted-v1') {
      counts.productionNativePromoted++;
    } else if (reference === 'native-bass-management-independent-v1') {
      counts.nativeIndependent++;
    } else if (nativeDirectDoublePattern.test(reference)) {
      counts.nativeDirectDouble++;
    } else {
      fail(`Unknown frozen golden parity reference: ${reference}`);
    }
  }
  return counts;
}

function loadSources() {
  const catalog = readJson(bindingCatalogPath);
  const graphContract = readJson(graphContractPath);
  const overlay = readJson(path.join(docsDataRoot, 'effects-v1.docs.json'));
  const overlaySchema = readJson(path.join(
    docsDataRoot, 'effects-v1.docs.schema.json'
  ));
  const mapping = readJson(path.join(docsDataRoot, 'effect-prose-map-v0.1.json'));
  const routes = readJson(path.join(docsDataRoot, 'routes-v0.1.json'));
  const locales = readJson(path.join(docsDataRoot, 'docs-locales.json'));
  const npmPackage = readJson(path.join(repoRoot, 'dsp', 'bindings', 'js', 'package.json'));
  const convenienceExports = readJson(path.join(
    repoRoot,
    'dsp',
    'bindings',
    'js',
    'convenience-exports-v0.1.json'
  ));
  const pythonProject = read(path.join(
    repoRoot, 'dsp', 'bindings', 'python', 'pyproject.toml'
  ));
  const pythonVersion = pythonProject.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
  const pythonName = pythonProject.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];

  validateSchemaValue(overlaySchema, overlay);
  if (!Array.isArray(catalog.effects) || catalog.effects.length === 0) {
    fail('The binding catalog must contain effects.');
  }
  const types = catalog.effects.map(effect => effect.type);
  if (new Set(types).size !== types.length) {
    fail('The binding catalog contains duplicate effect types.');
  }
  const overlayTypes = Object.keys(overlay.effects ?? {});
  const mappingTypes = Object.keys(mapping.effects ?? {});
  for (const [label, values] of [
    ['docs overlay', overlayTypes],
    ['effect prose mapping', mappingTypes]
  ]) {
    if (JSON.stringify([...values].sort()) !== JSON.stringify([...types].sort())) {
      fail(`${label} must contain exactly the binding catalog effect types.`);
    }
  }
  if (JSON.stringify(overlay.categories?.map(category => category.id)) !==
      JSON.stringify(categoryOrder)) {
    fail('The docs category taxonomy or order is invalid.');
  }
  const slugs = types.map(type => {
    const explicit = overlay.effects[type].slug;
    return explicit === undefined
      ? slugForType(type)
      : validateEffectSlug(explicit, `Explicit slug for ${type}`);
  });
  if (new Set(slugs).size !== slugs.length) {
    fail('Effect slugs must be unique.');
  }
  for (const type of types) {
    const entry = overlay.effects[type];
    if (!entry.displayName || !entry.summary ||
        !categoryOrder.includes(entry.category) ||
        typeof entry.sourceGenerating !== 'boolean') {
      fail(`The docs overlay entry for ${type} is incomplete.`);
    }
  }
  if (npmPackage.version !== pythonVersion ||
      npmPackage.name !== '@effetune/dsp' ||
      pythonName !== 'effetune') {
    fail('Package identities and docs version must match.');
  }
  if (convenienceExports.version !== 1 ||
      !Array.isArray(convenienceExports.exports) ||
      convenienceExports.exports.length === 0) {
    fail('The JavaScript convenience export manifest is invalid.');
  }
  const catalogTypes = new Set(types);
  const convenienceTypes = convenienceExports.exports.map(entry => entry.type);
  if (new Set(convenienceTypes).size !== convenienceTypes.length ||
      convenienceExports.exports.some(entry =>
        !catalogTypes.has(entry.type) ||
        entry.class !== entry.type ||
        entry.factory !== `create${entry.type}`)) {
    fail('The JavaScript convenience export manifest has invalid symbol pairs.');
  }
  const localized = routes.localizedOverviews?.locales;
  if (!Array.isArray(localized) || localized.some(locale => !locales[locale])) {
    fail('Every localized overview must have an explicit locale resource.');
  }
  routeMap(routes);
  const dsd = catalog.effects.find(effect => effect.type === 'DSD64IMDSimulator');
  if (dsd &&
      (dsd.minimumSampleRate !== 88200 || dsd.effectiveDelaySamples !== 63)) {
    fail('DSD64IMDSimulator binding metadata is not docs-ready.');
  }
  const referenceOrigin = frozenReferenceOrigin();
  const referenceOriginTotal = Object.values(referenceOrigin)
    .reduce((total, count) => total + count, 0);
  if (referenceOriginTotal !== types.length) {
    fail('The frozen golden reference origin does not cover every catalog effect.');
  }
  return {
    catalog,
    graphContract,
    overlay,
    mapping,
    routes,
    locales,
    npmPackage,
    convenienceExports,
    referenceOrigin
  };
}

export function routeMap(routes) {
  const publicRoot = validatePublicRoot(routes.publicRoot);
  const result = new Map();
  const canonicalPaths = new Set();
  for (const route of routes.routes) {
    if (result.has(route.id)) fail(`Duplicate route id: ${route.id}`);
    if (!['launch', 'merged', 'post-launch'].includes(route.status)) {
      fail(`Invalid route status: ${route.id}`);
    }
    const pathPlaceholders = route.pathPlaceholders ?? [];
    if (!Array.isArray(pathPlaceholders)) {
      fail(`Route ${route.id} pathPlaceholders must be an array.`);
    }
    validatePublicPath(
      route.path,
      `Route ${route.id} path`,
      publicRoot,
      pathPlaceholders
    );
    if (route.status === 'launch' && route.path.includes('#')) {
      fail(`Launch route ${route.id} must not contain a fragment.`);
    }
    if (route.status === 'merged' && !route.path.includes('#')) {
      fail(`Merged route ${route.id} must contain a fragment.`);
    }
    const anchors = route.anchors ?? [];
    if (!Array.isArray(anchors) ||
        new Set(anchors).size !== anchors.length ||
        anchors.some(anchor => !safeSlugPattern.test(anchor))) {
      fail(`Route ${route.id} anchors must be unique safe lower-kebab-case.`);
    }
    if (['launch', 'merged'].includes(route.status)) {
      if (canonicalPaths.has(route.path)) {
        fail(`Duplicate canonical public route: ${route.path}`);
      }
      canonicalPaths.add(route.path);
    }
    if (route.dynamic === 'catalog-effects' &&
        JSON.stringify(pathPlaceholders) !== JSON.stringify(['effect-slug'])) {
      fail('The catalog effect route must declare {effect-slug}.');
    }
    if (route.status === 'launch' && !route.output && !route.source) {
      fail(`Launch route ${route.id} must declare output or source.`);
    }
    if (route.output) {
      validateManifestRelativePath(
        route.output,
        `Route ${route.id} output`,
        route.dynamic === 'catalog-effects' ? ['effect-slug'] : []
      );
    }
    if (route.source) {
      validateManifestRelativePath(route.source, `Route ${route.id} source`);
      resolveUnderRoot(repoRoot, route.source, `Route ${route.id} source`);
    }
    result.set(route.id, route);
  }
  const launchByPath = new Map(
    [...result.values()]
      .filter(route => route.status === 'launch')
      .map(route => [route.path, route])
  );
  for (const route of result.values()) {
    if (route.status !== 'merged') continue;
    const [pathname, fragment] = route.path.split('#');
    const launch = launchByPath.get(pathname);
    if (!launch) {
      fail(`Merged route ${route.id} must resolve to a launch route.`);
    }
    if (!(launch.anchors ?? []).includes(fragment)) {
      fail(
        `Merged route ${route.id} fragment must be declared by launch route ` +
        `${launch.id}: ${fragment}`
      );
    }
  }
  const localized = routes.localizedOverviews;
  if (!localized || !Array.isArray(localized.locales) ||
      localized.locales.length === 0) {
    fail('Localized overview routes must declare at least one locale.');
  }
  validatePublicPath(
    localized.path,
    'Localized overview path',
    publicRoot,
    ['locale']
  );
  if (new Set(localized.locales).size !== localized.locales.length) {
    fail('Localized overview locales must be unique.');
  }
  for (const locale of localized.locales) {
    validateEffectSlug(locale, 'Localized overview locale');
    const publicPath = expandPublicPath(
      localized.path,
      { locale },
      `Localized overview path ${locale}`
    );
    if (canonicalPaths.has(publicPath)) {
      fail(`Duplicate canonical public route: ${publicPath}`);
    }
    canonicalPaths.add(publicPath);
  }
  validateManifestRelativePath(
    localized.output,
    'Localized overview output',
    ['locale']
  );
  const navigation = routes.navigation;
  if (!navigation || !Array.isArray(navigation.groups) ||
      navigation.groups.length === 0) {
    fail('DSP navigation must declare at least one group.');
  }
  validateManifestRelativePath(navigation.output, 'Navigation output');
  resolveUnderRoot(repoRoot, navigation.output, 'Navigation output');
  const navigationLabels = new Set();
  const navigationRouteIds = new Set();
  for (const group of navigation.groups) {
    if (typeof group.label !== 'string' || !group.label.trim() ||
        navigationLabels.has(group.label)) {
      fail('DSP navigation group labels must be non-empty and unique.');
    }
    navigationLabels.add(group.label);
    if (!Array.isArray(group.routeIds) || group.routeIds.length === 0) {
      fail(`DSP navigation group ${group.label} has no route IDs.`);
    }
    for (const routeId of group.routeIds) {
      if (navigationRouteIds.has(routeId)) {
        fail(`DSP navigation route ID is duplicated: ${routeId}`);
      }
      navigationRouteIds.add(routeId);
      const route = result.get(routeId);
      if (!route) fail(`DSP navigation route ID is missing: ${routeId}`);
      if (route.status !== 'launch') {
        fail(`DSP navigation target must be a launch route: ${routeId}`);
      }
    }
  }
  const outputIds = new Set();
  for (const descriptor of routes.nonRouteOutputs ?? []) {
    if (!descriptor.id || outputIds.has(descriptor.id)) {
      fail(`Duplicate or missing non-route output ID: ${descriptor.id ?? ''}`);
    }
    outputIds.add(descriptor.id);
    validateManifestRelativePath(
      descriptor.output,
      `Non-route output ${descriptor.id}`
    );
    resolveUnderRoot(
      repoRoot,
      descriptor.output,
      `Non-route output ${descriptor.id}`
    );
    const hasSnippet = typeof descriptor.snippet === 'string';
    const hasSummary = typeof descriptor.summary === 'string';
    if (hasSnippet === hasSummary) {
      fail(`Non-route output ${descriptor.id} must declare one content source.`);
    }
    if (hasSnippet) {
      validateManifestRelativePath(
        descriptor.snippet,
        `Non-route snippet ${descriptor.id}`
      );
      resolveUnderRoot(
        path.join(docsDataRoot, 'snippets'),
        descriptor.snippet,
        `Non-route snippet ${descriptor.id}`
      );
      if (descriptor.graphSnippet !== undefined) {
        if (typeof descriptor.graphSnippet !== 'string') {
          fail(`Non-route Graph snippet ${descriptor.id} must be a path.`);
        }
        validateManifestRelativePath(
          descriptor.graphSnippet,
          `Non-route Graph snippet ${descriptor.id}`
        );
        resolveUnderRoot(
          path.join(docsDataRoot, 'snippets'),
          descriptor.graphSnippet,
          `Non-route Graph snippet ${descriptor.id}`
        );
      }
    } else if (!['python', 'javascript'].includes(descriptor.summary)) {
      fail(`Non-route output ${descriptor.id} has an invalid summary source.`);
    }
  }
  return result;
}

function routeOutput(routes, id, replacements = {}) {
  const route = routeMap(routes).get(id);
  if (!route?.output) fail(`Route ${id} has no generated output.`);
  let relative = route.output;
  for (const [key, value] of Object.entries(replacements)) {
    relative = relative.replace(`{${key}}`, value);
  }
  if (relative.includes('{')) fail(`Route ${id} has unresolved output variables.`);
  return resolveUnderRoot(repoRoot, relative, `Route ${id} output`);
}

function extractAppSections(catalog, overlay, mapping) {
  const sourceCache = new Map();
  const destinationBySourceFragment = new Map();
  for (const effect of catalog.effects) {
    const [source, heading] = mapping.effects[effect.type];
    const sourceKey = source.replaceAll('\\', '/');
    destinationBySourceFragment.set(
      `${sourceKey}#${headingSlug(heading)}`,
      `/dsp/effects/${overlay.effects[effect.type].slug ?? slugForType(effect.type)}/`
    );
  }
  // App-only display subsections are omitted from library pages.
  const guiOnlyHeadings = new Set(mapping.guiOnlyHeadings);
  const sections = new Map();
  for (const effect of catalog.effects) {
    const [relativeSource, heading] = mapping.effects[effect.type];
    const sourcePath = path.join(repoRoot, relativeSource);
    const source = sourceCache.get(sourcePath) ?? read(sourcePath);
    sourceCache.set(sourcePath, source);
    const lines = source.replaceAll('\r\n', '\n').split('\n');
    const startIndexes = lines.flatMap((line, index) =>
      line === `## ${heading}` ? [index] : []
    );
    if (startIndexes.length !== 1) {
      fail(`${relativeSource}: expected exactly one "## ${heading}" heading.`);
    }
    const start = startIndexes[0];
    let end = lines.length;
    for (let index = start + 1; index < lines.length; index += 1) {
      if (/^##\s+/.test(lines[index])) {
        end = index;
        break;
      }
    }
    let skipping = false;
    const sectionLines = lines.slice(start, end).filter(line => {
      if (/^###\s/.test(line)) skipping = guiOnlyHeadings.has(line.slice(4));
      return !skipping;
    });
    const sourceKey = relativeSource.replaceAll('\\', '/');
    // Library pages live at other paths, so relative links are rewritten: a link to
    // a mapped app section becomes its library page, anything else a GitHub URL.
    const section = sectionLines.join('\n').trimEnd().replace(
      /\]\(([^)\s]+)\)/g,
      (match, target) => {
        if (target.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(target)) return match;
        const [file, fragment = ''] = target.split('#', 2);
        const repoPath = file
          ? path.posix.normalize(path.posix.join(path.posix.dirname(sourceKey), file))
          : sourceKey;
        if (repoPath.startsWith('../') || !fs.existsSync(path.join(repoRoot, repoPath))) {
          fail(`${relativeSource}: link target ${target} does not exist.`);
        }
        const destination = destinationBySourceFragment.get(
          `${repoPath}#${fragment.toLowerCase()}`
        );
        if (!file && !destination) {
          fail(`${relativeSource}: unresolved fragment-only link #${fragment}.`);
        }
        return `](${destination ??
          `${githubBlobRoot}${repoPath}${fragment ? `#${fragment}` : ''}`})`;
      }
    );
    sections.set(effect.type, section);
  }
  return sections;
}

function snakeCase(value) {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function parameterTable(effect) {
  if (effect.parameters.length === 0) {
    return 'This effect has no semantic parameters.';
  }
  const rows = [
    '| Semantic name | Python constructor keyword | Type / count | Default | Unit | Range or values |',
    '|---|---|---:|---|---|---|'
  ];
  for (const parameter of effect.parameters) {
    const bounds = parameter.values
      ? parameter.values.map(value => `\`${value}\``).join(', ')
      : parameter.minimum !== undefined || parameter.maximum !== undefined
        ? `${parameter.minimum ?? 'not declared'} … ${parameter.maximum ?? 'not declared'}`
        : parameter.maximumLength !== undefined
          ? `maximum length ${parameter.maximumLength}`
          : 'Not declared in catalog';
    rows.push(
      `| \`${parameter.name}\` | \`${snakeCase(parameter.name)}\` | ` +
      `${parameter.type} / ${parameter.count} | ` +
      `\`${JSON.stringify(parameter.default)}\` | ` +
      `${parameter.unit ?? 'Not declared in catalog'} | ${bounds} |`
    );
  }
  return rows.join('\n');
}

const monoFirAsset = 'One coefficient channel in `mono` topology. The same filter runs on every selected channel.';
const assetRequirements = Object.freeze({
  CrosstalkCancellation: 'Four coefficient channels in `trueStereo` topology, ordered LL, LR, RL, RR. The selector must select exactly two channels.',
  FIRCrossover: 'One coefficient channel per band (`bandCount` channels) in `matrix` topology. Select an even number of channels from 4 to 16, at least `2 × bandCount`. Put the stereo input in lanes 0 and 1. Band `b` leaves on lanes `2b` and `2b + 1`, and any remaining lanes are silent. In Python, give the matching paths (input 0 to lane `2b`, input 1 to lane `2b + 1`, both through IR channel `b`) and `input_count=2`.',
  FiveBandFIRPEQ: monoFirAsset,
  GroupDelayEQ: monoFirAsset,
  GroupDelayPEQ: monoFirAsset,
  HeadphoneEQ: monoFirAsset,
  IRReverb: '`channelMode` sets the topology. `mono` uses one IR channel for every selected channel. `independent` uses one IR channel per selected channel. `trueStereo` uses four IR channels (LL, LR, RL, RR) and exactly two selected channels. `matrix` uses explicit convolution paths. `automatic` chooses `mono` for a one-channel IR, `trueStereo` for a four-channel IR on two selected channels, and `independent` when the IR has one channel per selected channel; give other layouts explicitly as `matrix`.',
  RoomEQ: 'One shared coefficient channel (`mono`) or one coefficient channel per selected channel (`independent`).'
});

const shelfQParameters = Object.freeze({
  FifteenBandPEQ: ['qValues', 'filterTypes', '`lowShelf` or `highShelf`'],
  FiveBandPEQ: ['qValues', 'filterTypes', '`lowShelf` or `highShelf`'],
  TonalBalanceEQ: ['adjustQ', 'adjustType', '`ls` or `hs`']
});

function shelfQNote(type) {
  const entry = shelfQParameters[type];
  if (!entry) return '';
  const [q, filterType, shelfValues] = entry;
  return `### Shelf Q limit

When \`${filterType}\` is ${shelfValues}, the effective \`${q}\` is limited to 2.0.
Larger values are accepted and behave as 2.0, as in the EffeTune app.`;
}

function assetRequirementRate(type) {
  return type === 'IRReverb'
    ? 'The IR sample rate must equal the convolution rate that `convolutionRate` selects: `full` is the processing rate, `half` is half of it, and `quarter` is a quarter of it (processing rates of 176.4 kHz and higher only). `auto` selects `half` at processing rates of 88.2 kHz and higher and `full` below that. `latency` `0` always uses `full`. The library does not resample the IR.'
    : 'The coefficient sample rate must equal the processing sample rate; the library does not resample coefficients.';
}

function assetRequirementSection(effect) {
  const layout = assetRequirements[effect.type];
  if (!layout) return '';
  const lines = [
    '### Asset requirements',
    '',
    `\`assets.impulseResponse\`: ${layout}`,
    '',
    assetRequirementRate(effect.type)
  ];
  if (effect.type !== 'IRReverb') {
    lines.push(
      '',
      'The library does not design this filter from the app controls described below. ' +
        'Supply finished coefficients, at most 131072 frames per channel.',
      '',
      '`latencyMode` is the convolution block size in samples. The filtered output is ' +
        'delayed by exactly this amount, and `"0"` adds no delay.',
      '',
      '`filterDelaySamples` declares the delay already contained in the coefficients, ' +
        'such as the center tap of a linear-phase FIR. The effect does not delay the ' +
        'filtered signal by this amount; it reports `latencyMode + filterDelaySamples` ' +
        'as its latency, and unselected channels are delayed by that total.' +
        (effect.type === 'CrosstalkCancellation'
          ? ' The dry part of the `strength` blend is also delayed by that total, so it ' +
            'lines up with the filtered signal only when `filterDelaySamples` matches ' +
            'the coefficients.'
          : '') +
        (effect.type === 'RoomEQ'
          ? ' `channelDelay` (0 to 3840 samples, default 0) delays the output by that ' +
            'many samples but is not included in the reported latency.'
          : '')
    );
  }
  return lines.join('\n');
}

function assetRequirementsTable() {
  return [
    '| Effect | `impulseResponse` layout |',
    '|---|---|',
    ...Object.entries(assetRequirements).map(([type, layout]) =>
      `| [\`${type}\`](/dsp/effects/${slugForType(type)}/#asset-requirements) | ${layout} |`)
  ].join('\n');
}

function effectContractDetails(effect) {
  if (['JustIntonation', 'ModeSwap', 'PitchCorrection', 'HarmonicEQ', 'F0Saturation'].includes(effect.type)) {
    const modeSwap = effect.type === 'ModeSwap';
    const pitchCorrection = effect.type === 'PitchCorrection';
    const harmonicEQ = effect.type === 'HarmonicEQ';
    const f0Saturation = effect.type === 'F0Saturation';
    const displayName = f0Saturation ? 'F0 Saturation' : harmonicEQ ? 'Harmonic EQ' : pitchCorrection ? 'Pitch Correction' : modeSwap ? 'Mode Swap' : 'Just Intonation';
    const rateAndLatency = f0Saturation
      ? 'Latency is 9,925 samples at 44.1 kHz, 10,526 at 48 kHz, 19,976 at 88.2 kHz,\n21,178 at 96 kHz, 40,078 at 176.4 kHz, 42,482 at 192 kHz, 80,282 at 352.8 kHz,\nand 85,090 at 384 kHz.'
      : harmonicEQ
      ? 'Latency is 4,800 samples at 44.1 or 48 kHz, 9,726 at 88.2 or 96 kHz,\n19,578 at 176.4 or 192 kHz, and 39,282 at 352.8 or 384 kHz.'
      : modeSwap || pitchCorrection
      ? 'Latency is 11,264 samples at 44.1 or 48 kHz, 22,654 at 88.2 or 96 kHz,\n45,434 at 176.4 or 192 kHz, and 90,994 at 352.8 or 384 kHz.'
      : 'Use 48 or 96 kHz. The effect reports 5,963 samples of latency at 48 kHz and\n11,956 samples at 96 kHz.';
    const scheduledParameters = f0Saturation ? '`drive`, `bias`, and `mix`' : harmonicEQ ? '`harmonicGain`' : pitchCorrection
      ? '`amount`, `speed`, `scale`, `key`, and `reference`' : modeSwap
      ? '`inputMode`, `key`, `minorScale`, `conversion`, `fromScale`, and `toScale`'
      : '`key` and `mode`';
    const settings = harmonicEQ ? 'gain settings' : f0Saturation || modeSwap || pitchCorrection ? 'parameter settings' : 'tuning settings';
    return `### Processing rate, channels, and latency

${rateAndLatency} Other processing rates raise a \`ValidationError\`.

Use the default \`channel="all"\` for mono or stereo audio. On a multichannel bus,
select a stereo pair with \`channel="stereo"\` for the first pair or a pair
selector such as \`"34"\` for channels 3 and 4. The other channels are delayed by
the same number of samples to keep them aligned. Selecting a single channel on
a stereo or wider bus, or \`"all"\` on a bus wider than stereo, raises a
\`ValidationError\`.

When an EffeTune app preset routes ${displayName} to **All** or a single
channel, import retains the channel and ${settings} and sets \`enabled: false\`
to preserve the app's bypass behavior. **Stereo** and stereo-pair entries keep
their enabled state.

The app's default **Stereo** routing becomes \`channel: "stereo"\` in the imported
Chain entry. For a mono Graph, change the entry to \`channel: "all"\` before
converting the Chain to a Graph.

Chain streams accept [scheduled updates](/dsp/concepts/streaming-and-events/) to
${scheduledParameters}. With [Graph v1](/dsp/reference/graph-v1/#apis), open a new
Graph stream with the updated settings.${modeSwap || pitchCorrection ? `

At higher rates, the same frequency range is shifted as at the base rate.
The delayed original signal preserves frequencies above that range.` : harmonicEQ ? `

The 16 entries of \`harmonicGain\` are in order from H1 (the fundamental) through
H16. Each value is a gain in dB. The same estimated gain changes apply to both
channels of a stereo pair. The effect uses one complete gain setting per
analysis window and blends overlapping windows, so updates take effect smoothly.
All-zero gains preserve the delayed input after existing correction tails have
cleared. At high sample rates, frequencies above the analysis bandwidth remain
in the delayed original signal.` : f0Saturation ? `

The \`drive\`, \`bias\`, and \`mix\` settings are applied to the corresponding input time.
A steady \`mix\` of zero preserves the delayed original signal. Frequencies above
the analysis bandwidth at high sample rates remain in the original signal.` : ''}${harmonicEQ || modeSwap || pitchCorrection || f0Saturation ? `

To recover the full output from a finite input, send zeros after the final frame
for the total processing latency and align the output by that latency.` : ''}${modeSwap ? `

### Choosing the scales

With \`conversion="Swap"\` (default), \`minorScale\` applies when the input is major,
whether selected with \`inputMode\` or detected in \`Auto\`. The \`Melodic\` setting
follows the direction of the melody.

With \`conversion="Scales"\`, set the tonic with \`key\` and the two scale codes with
\`fromScale\` and \`toScale\` (Python constructor keywords \`from_scale\` and \`to_scale\`).
This mode ignores \`inputMode\` and \`minorScale\`. Each input degree maps to the
corresponding output degree. Equal codes preserve the delayed input.

Start with Ionian (major) at 0. Add 1 for ♭2, 2 for ♭3, 4 for ♭6 and 8 for ♭7.
Then add 16 for ♯4 or 32 for ♭5, or leave both unchanged. Choose at most one of
these last two alterations. The resulting integer ranges from 0 to 47.

| Scale | Code | Scale | Code | Scale | Code |
|---|---:|---|---:|---|---:|
| Ionian | 0 | Lydian | 16 | Locrian | 47 |
| Dorian | 10 | Mixolydian | 8 | Harmonic Minor | 6 |
| Phrygian | 15 | Aeolian | 14 | Melodic Minor (Ascending) | 2 |

For C Dorian to C harmonic minor, set \`conversion\` to \`"Scales"\`, \`key\` to \`"C"\`,
\`fromScale\` to \`10\` (♭3 + ♭7) and \`toScale\` to \`6\` (♭3 + ♭6). A moves down to A♭
and B♭ moves up to B. Code 2 uses the ascending melodic minor scale in both
directions.` : ''}`;
  }
  if (effect.type === 'Volume') {
    return `### Gain changes and automation

The initial \`volume\` setting applies immediately when processing starts. Later
target changes, including scheduled events and JavaScript \`setParam\`, move from the current
linear gain to \`10 ** (volume / 20)\` over \`ceil(sampleRate * 0.005)\` samples
(5 ms, rounded up to whole samples). The interpolation is linear in gain, not dB.
The event sample uses the first interpolation step; the target is reached on the
last sample of that interval. A new target during a transition starts a fresh
5 ms transition from the gain already reached.

At 48 kHz, a target change at frame 128 finishes at frame 367. This smoothing
reduces abrupt gain changes but means an event does not produce an instantaneous
level switch or an arbitrary sample-by-sample gain curve. See the executable
Python and JavaScript [Volume automation examples](/dsp/concepts/streaming-and-events/#volume-automation).`;
  }
  if (effect.type === 'BassManagement') {
    return `### Bass Management channel roles and routing

\`roles\`, \`frequencies\`, \`slopes\`, \`routes\`, and \`routeInversions\` each
contain exactly 16 entries. Entry \`n\` describes input channel \`n\` (zero-based).
The channel role codes are:

| Value | Role | Output when Sub routing is configured |
|---|---|---|
| \`0\` | Full Range | The full signal stays on the matching main output. |
| \`1\` | Managed | The high-pass signal stays on the matching main output; low frequencies go to the selected Sub outputs. |
| \`2\` | LFE | The signal goes only to selected Sub outputs, with optional low-pass filtering controlled by \`lfeLowpass\`. |
| \`3\` | Unused | This input contributes no signal. The same channel can still serve as a Sub output receiving other inputs. |

\`subs\` is an output bit mask: bit \`m\` reserves output channel \`m\` for Sub
signals. For example, \`subs=4\` (\`1 << 2\`) selects the third output. Every
Managed or LFE input needs a nonzero route, and every route must target selected
Sub outputs. Main outputs (roles 0/1) cannot also be Sub outputs. A contribution
routed to multiple Sub outputs is divided equally among those destinations;
contributions from different inputs are summed. \`headroom\` scales all outputs.
Use \`channel="all"\` and provide a bus wide enough for every configured input
and Sub output. The effect preserves the bus width: for stereo plus one Sub,
pass three channels with a silent third input slot.

The library defaults are all roles \`0\` and \`subs=0\`. With \`subs=0\`, routing
is unconfigured and every channel passes through, including inputs marked
Managed, LFE, or Unused (with \`headroom\` and the selected phase delay).
The app initializes available input roles to Managed, but that UI initialization
does not change the library constructor defaults.

This IIR example splits 40 Hz and 1 kHz stereo input at 80 Hz and sends the bass
to output 2. The -6 dB headroom accommodates the summed left/right bass:

${codeBlock('python', read(path.join(docsDataRoot, 'snippets', 'bass-management-stereo-sub.py')))}

The equivalent Chain v1 JSON can be loaded with \`Chain.from_preset(document)\`
in Python or \`createChain(document)\` in JavaScript, using the same three-channel
audio bus:

${codeBlock('json', read(path.join(docsDataRoot, 'snippets', 'bass-management-stereo-sub.json')))}

### Bass Management route polarity

\`routes\` and \`routeInversions\` are 16-entry integer bit-mask arrays. Entry \`n\`
applies to input channel \`n\`, and bit \`m\` selects output channel \`m\`, with both
indices zero-based. A set bit in \`routeInversions[n]\` reverses only that input's
bass or LFE contribution on the corresponding enabled route; it does not affect
the matching main output.

When \`subs\` is nonzero, \`routeInversions[n]\` must be a subset of \`routes[n]\`,
and both route masks must target only output channels selected by \`subs\`. A
configuration that violates either condition raises \`ValidationError\`.

### Linear low-pass coefficient asset

An \`assets.impulseResponse\` reference is required when \`phase="Linear"\`,
\`subs\` is nonzero, and at least one input has either role Managed or role LFE
with \`lfeLowpass=true\`. IIR mode, unconfigured routing, and Linear routing containing
only Full Range, Unused, or unfiltered LFE inputs do not use a filter asset;
supplying one for those configurations raises \`AssetError\`.

Supply finite planar float32 coefficients at exactly the processing sample rate.
There is one IR channel per Managed or low-pass-filtered LFE input, ordered by
ascending input channel index. Each IR channel has exactly \`Number(taps)\`
frames: 8192, 16384, or 32768. An automatic topology is accepted and expanded
to diagonal matrix paths. With explicit \`topology="matrix"\`, the paths must be
\`(inputSlot=n, outputSlot=n, irChannel=k)\` in that same order; \`k\` counts only
the filtered inputs. Set Python \`AssetData.input_count\` to the processing bus
width; JavaScript derives it from the processing bus when preparing ETA1 assets.
These diagonal paths compute each input's low-pass signal;
\`routes\` then distribute it to Sub outputs.

Design the low-pass FIR around sample \`Number(taps)/2\`. The main signal is the
delayed input minus the low-pass signal. The reported delay is
\`Number(taps)/2 + 128\` samples, including the convolution block delay.
The library consumes your coefficients; it does not synthesize them from
\`frequencies\`/\`slopes\` or \`lfeFrequency\`/\`lfeSlope\`. Changing those values
requires preparing corresponding coefficients and a new stream. Use the desired
cutoff/slope for each Managed input and the LFE settings for each filtered LFE
input; duplicate a filter channel when two inputs use identical coefficients.

This complete NumPy example prepares an 80 Hz, 24 dB/oct low-pass magnitude curve
with a -6 dB crossover point, centers and tapers its FIR, and uses two identical
IR channels for left/right. The Sub output carries their summed low frequencies.
It pads the input to retain delayed output; offline processing otherwise returns
the same number of frames as its input.

${codeBlock('python', read(path.join(docsDataRoot, 'snippets', 'bass-management-linear.py')))}`;
  }
  if (effect.type === 'SoundFontPlayer') {
    return `### Playing MIDI

\`assets.soundFont\` takes a bank prepared as described in
[SoundFont banks](/dsp/concepts/assets-and-bundles/#soundfont-banks). Streams accept
note, control change, program change, and pitch bend messages as
[MIDI events](/dsp/concepts/streaming-and-events/#midi-events), and an
\`EffeTuneNode\` accepts them in real time through \`sendMidi()\`. One-shot
\`process()\` on an effect or Chain does not accept MIDI; there, \`previewMidi\` is the
only way to make the player sound. Graphs cannot deliver MIDI, so a Graph that
contains this effect, even a disabled one, raises \`ValidationError\` with
\`GRAPH_UNSUPPORTED_CAPABILITY\` when it is created. The output is added to the input,
so silent input yields the instrument alone. [MIDI to WAV](/dsp/cookbook/midi-to-wav/)
renders a MIDI file.

### Parameter values

- Leave \`midiChannel\` at \`0\` (default) to receive all 16 MIDI channels, or set it
  to \`1\` through \`16\` to select one channel. \`midiChannelsOff\` then excludes
  channels from that selection. Each set bit disables one channel, starting with
  bit 0 for channel 1. For example, \`512\` excludes channel 10 and the default
  \`0\` excludes none.
- \`transpose\` shifts melodic notes by −12 to +12 semitones. The default is
  \`0\`. Drum parts keep their original keys.
- \`tuning\`: \`0\` (default) is Equal temperament, \`1\` is Just intonation, and \`2\`
  is quarter-comma Meantone. \`tuningKey\` names the key the tuning is built on:
  \`0\` to \`11\` are C to B major and \`12\` to \`23\` are C to B minor. The default is
  \`0\` (C major). The correction follows each note's key before \`transpose\`, so
  transposing does not change it, and drum parts are never retuned. A tuning
  change applies to the next note; sounding notes keep their pitch.
- \`respondGm\`, \`respondGs\` and \`respondXg\` each enable playback for the
  corresponding MIDI system. All three default to \`true\`. The library starts
  in GM mode and its MIDI API ignores system reset messages.
- \`sampleQuality\`: \`0\` (default) is FIR (64 taps), \`1\` is FIR (32 taps), and \`2\`
  is Cubic (4 points). The library default is FIR (64 taps), unlike the app's
  FIR (32 taps) default described below.
- \`previewMidi\`: \`-1\` (default) is off; \`0\` to \`127\` holds that MIDI note
  until the value changes.
- \`previewChannel\`: the zero-based MIDI channel of the preview note, so \`0\` is
  MIDI channel 1 and \`15\` is channel 16.`;
  }
  if (effect.type === 'SpatialMapper') {
    return `### Spatial Mapper matrix layout and bus width

\`directMatrix\`, \`diffuseMatrix\`, and \`residualMatrix\` each contain exactly
256 gains: a 16-row by 16-column matrix flattened in row-major order. Rows are
outputs, columns are analyzed inputs, and all indices are zero-based:

\`index = outputChannel * 16 + inputChannel\`

The stride is always 16, including a three-channel bus. For example, gain from
input 0 to output 2 belongs at index 32, not index 2. Use zero for unused routes;
negative gains invert polarity. Each matrix routes its own separated component,
and the three routed components are summed. \`energyPreservation\` can normalize
component levels, so matrix gains alone do not define the final output amplitude.

\`inputChannels\` selects the first N channels to analyze (limited to the actual
bus width); it does not allocate outputs. The processing bus determines output
width, which is preserved. Add silent channels before processing when additional
outputs are needed, or provide a Graph layout with that bus width. Only columns
below the effective input count and rows within the bus participate in routing.
A channel beyond the analyzed inputs passes through with the effect's delay if
no component matrix routes any analyzed input to that output; once such a route
exists, that channel is used as a mapped output instead.

### Center Extract API example

The app's Center Extract preset routes Direct left/right components to output 2
with gains 0.7, retaining identity matrices for Diffuse and Residual components.
It uses \`directness=90\`, \`separation=85\`, and the other values shown below.
This example supplies a three-channel bus: stereo input plus a silent center slot.
The correlated 440 Hz input produces an extracted center signal. The result also
retains left/right Diffuse and Residual components; it is not a simple mono sum.

${codeBlock('python', read(path.join(docsDataRoot, 'snippets', 'spatial-mapper-center.py')))}

Use the corresponding camelCase semantic names and the same 256-entry arrays in
JavaScript options or Chain JSON. Preset labels in the app are not library
constructor parameters; the example explicitly supplies their values.`;
  }
  if (effect.type !== 'Matrix') return '';
  return `### Matrix route grammar

\`matrixRoutes\` uses the complete grammar \`(p?[0-9a-f][0-9a-f])*\`. Two independent
limits apply: the string is at most 3,072 characters, and it may contain at
most 1,024 routes. Exceeding either raises \`ValidationError\`; the route-count
limit is enforced when the chain is prepared for processing, not when the
effect is constructed. Route tokens are concatenated directly, with no
separators and no whitespace. Each token is an optional \`p\`, one
input-channel digit, and one output-channel digit.
For example, \`p01\` sends input 0 to output 1 with polarity inverted.
Without \`p\`, the route keeps its polarity.

The empty string is valid and produces silence. Channel indices are zero-based.
The grammar accepts lowercase hexadecimal digits \`0\` through \`f\`, representing
indices 0 through 15. Audio carries at most 16 channels, and index \`n\` is routable only when
the processing call has more than \`n\` channels. Any route whose input or
output is unavailable is silently ignored. Routes targeting the
same available output are summed, and an output with no surviving route stays
silent. A string that does not match \`^(?:p?[0-9a-f][0-9a-f])*$\` raises
\`ValidationError\`.

\`"0011"\` is stereo passthrough, \`"0110"\` swaps left and right, and
\`"p0011"\` inverts the left channel only.`;
}

const npmExportDescriptions = Object.freeze({
  '.': 'Main ESM API: Chain, effects, ETA1, and catalog helpers',
  './worklet': 'AudioWorklet `EffeTuneNode` wrapper',
  './processor': 'Side-effect AudioWorklet processor module',
  './schemas/chain-v1.json': 'Chain v1 JSON Schema',
  './schemas/graph-v1.json': 'Graph v1 JSON Schema',
  './schemas/bundle-v1.json': 'Bundle v1 JSON Schema',
  './catalog': 'ESM catalog exports',
  './catalog.json': 'Machine-readable effect catalog JSON'
});

function npmExportTable(npmPackage) {
  const exportPaths = Object.keys(npmPackage.exports ?? {});
  const describedPaths = Object.keys(npmExportDescriptions);
  if (JSON.stringify([...exportPaths].sort()) !==
      JSON.stringify([...describedPaths].sort())) {
    fail('Every npm package export needs one public documentation description.');
  }
  return [
    '| Import specifier | Use |',
    '|---|---|',
    ...exportPaths.map(exportPath => {
      const specifier = exportPath === '.'
        ? npmPackage.name
        : `${npmPackage.name}${exportPath.slice(1)}`;
      return `| \`${specifier}\` | ${npmExportDescriptions[exportPath]} |`;
    })
  ].join('\n');
}

function contractBadges(effect) {
  const badges = [
    `Seeded: **${effect.seeded ? 'yes' : 'no'}**`,
    effect.sampleRates
      ? `Catalog sample rates: **${effect.sampleRates.join(', ')} Hz**`
      : 'Catalog sample rates: **not declared; this does not mean unsupported**',
    `Assets: **${effect.assets.length
      ? effect.assets.map(asset => `${asset.name} (${asset.kind})`).join(', ')
      : 'none'}**`,
    `Catalog-declared latency: **${effect.latency.kind}**` +
      `${effect.latency.dependsOn?.length
        ? `; depends on ${effect.latency.dependsOn.join(', ')}`
        : ''}`
  ];
  if (effect.minimumSampleRate !== undefined) {
    badges.push(
      `Simulation activation: **${effect.minimumSampleRate} Hz or higher**; ` +
      'lower rates are accepted and use dry passthrough'
    );
  }
  if (effect.effectiveDelaySamples !== undefined) {
    badges.push(
      `Effective delay on the active processing path: ` +
      `**${effect.effectiveDelaySamples} samples**`
    );
  }
  if (effect.telemetry.length) {
    badges.push(
      publicTelemetryTypes.has(effect.type)
        ? 'Telemetry: **decoded semantic observations are available**'
        : 'Telemetry: **catalog metadata only; no public observation API**'
    );
  }
  return badges.map(item => `- ${item}`).join('\n');
}

function effectPage(effect, docsEntry, appSection) {
  const slug = docsEntry.slug ?? slugForType(effect.type);
  const conceptNotices = [];
  if (effect.assets.some(asset => asset.required)) {
    const anchor = effect.assets.some(asset => asset.kind === 'soundFont')
      ? 'soundfont-banks'
      : 'asset-required-effects';
    conceptNotices.push(
      `See [Assets and bundles](/dsp/concepts/assets-and-bundles/#${anchor}) before using this effect.`
    );
  } else if (effect.assets.length) {
    conceptNotices.push(
      'Some configurations use an external asset. See [Assets and bundles](/dsp/concepts/assets-and-bundles/) for resolver and bundle contracts.'
    );
  }
  if (publicTelemetryTypes.has(effect.type)) {
    conceptNotices.push(
      'Use the opt-in decoded telemetry callback or subscription API to observe this effect. See [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry).'
    );
  } else if (effect.telemetry.length) {
    conceptNotices.push(
      'This type has catalog telemetry metadata but no public observation API. See [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry).'
    );
  }
  if (docsEntry.sourceGenerating) {
    conceptNotices.push(
      'This type can intentionally generate output from zero input at an active setting. See [Processing model](/dsp/concepts/processing-model/#source-generating-effects).'
    );
  }
  const extraSection = assetRequirementSection(effect) || shelfQNote(effect.type);
  const concept = conceptNotices.length
    ? `\n${conceptNotices.join('\n\n')}\n`
    : '';
  return frontMatter(
    `${docsEntry.displayName} — EffeTune DSP`,
    `/dsp/effects/${slug}/`,
    docsEntry.summary
  ) + [
    `# ${docsEntry.displayName}`,
    '',
    `Semantic type: \`${effect.type}\` · Category: ${docsEntry.category}`,
    '',
    docsEntry.summary,
    concept,
    '## Contract',
    '',
    contractBadges(effect),
    '',
    parameterTable(effect),
    '',
    effectContractDetails(effect),
    '',
    ...(extraSection ? [extraSection, ''] : []),
    '## EffeTune app documentation',
    '',
    '> The following section is reproduced from the English EffeTune app documentation. ' +
      'It describes the app UI, so it can mention controls, meters, and displays that the ' +
      'library does not provide, and its parameter names and values can differ from the API ' +
      'through transforms or value maps. Only the parameters in the Contract table above, ' +
      'plus the telemetry described in [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry), ' +
      'are part of the library API; the Contract is ' +
      'authoritative. Some parameters take effect only when a related setting enables them.',
    '',
    appSection.replace(/(\S)([ \t]+)$/gm, (_match, content, trailing) =>
      trailing.length >= 2 ? `${content}<br>` : content),
    '',
    '[Back to all effects](/dsp/effects/)',
    ''
  ].join('\n');
}

function effectsIndex(catalog, overlay) {
  const categories = new Map(categoryOrder.map(category => [category, []]));
  for (const effect of catalog.effects) {
    categories.get(overlay.effects[effect.type].category).push(effect);
  }
  const blocks = [];
  for (const category of overlay.categories) {
    blocks.push(`## ${category.label}`, '');
    for (const effect of categories.get(category.id)) {
      const entry = overlay.effects[effect.type];
      const slug = entry.slug ?? slugForType(effect.type);
      blocks.push(
        `- [${entry.displayName}](/dsp/effects/${slug}/) (\`${effect.type}\`) — ` +
        `${entry.summary} ` +
        `<span data-effect-tags="${category.id} ${effect.seeded ? 'seeded' : ''} ` +
        `${effect.assets.length ? 'asset' : ''}"></span>`
      );
    }
    blocks.push('');
  }
  return frontMatter(
    'EffeTune DSP effects',
    '/dsp/effects/',
    'Browse every semantic effect type in the EffeTune DSP binding catalog.'
  ) + [
    '# Effects',
    '',
    `Browse all ${catalog.effects.length} semantic types registered in the v1 binding catalog. ` +
      'The list remains readable without JavaScript.',
    '',
    '<label for="effect-filter">Filter effects</label>',
    '<input id="effect-filter" type="search" placeholder="Name, type, category, seeded, or asset" data-dsp-effect-filter>',
    '<p role="status" aria-live="polite" data-dsp-effect-count></p>',
    '',
    ...blocks
  ].join('\n');
}

function landingPage(catalog, version, convenienceExports) {
  return frontMatter(
    'EffeTune DSP Library',
    '/dsp/',
    'Deterministic MIT-licensed DSP for Python, JavaScript, and AudioWorklet.'
  ) + [
    '# EffeTune DSP Library',
    '',
    '**Deterministic DSP for Python, JavaScript, browsers, humans, and agents.**',
    '',
    `EffeTune DSP v${version} is an MIT-licensed audio processing library with ` +
      `${catalog.effects.length} catalog-registered effects, analyzers, and utilities. ` +
      'Python and WebAssembly run the same host-neutral C++20 core and use the same semantic ' +
      'Chain JSON, so a preset does not need to be reauthored for each surface.',
    '',
    'Process arrays and files offline, keep state across a continuous stream, or run the ' +
      'package-owned AudioWorklet in a browser. The EffeTune app is an optional visual preset ' +
      'editor; the Python and JavaScript packages work independently.',
    '',
    '[Python Start](/dsp/getting-started/python/){: .dsp-cta } · ' +
      '[JavaScript Start](/dsp/getting-started/javascript/){: .dsp-cta } · ' +
      '[AudioWorklet Start](/dsp/getting-started/audioworklet/){: .dsp-cta } · ' +
      '[CLI Start](/dsp/getting-started/cli/){: .dsp-cta }',
    '',
    'Try the [live demo](/dsp/demo/) or follow the ' +
      '[schema-driven agent recipe](/dsp/cookbook/schema-driven-agent/).',
    '',
    '<iframe class="dsp-demo-frame" src="/dsp/demo/?compact=1" title="EffeTune DSP live demo"></iframe>',
    '',
    '**No upload. No CDN.** The demo uses the package-owned WASM and AudioWorklet.',
    '',
    '## One library, several ways to work',
    '',
    `The [Python API](/dsp/api/python/) provides semantic classes for all ` +
      `${catalog.effects.length} catalog types, with NumPy-oriented offline and streaming ` +
      'processing. The [JavaScript API](/dsp/api/javascript/) makes every catalog type ' +
      `available through generic \`createEffect\` and Chain APIs, plus ` +
      `${convenienceExports.exports.length} generated named class/factory pairs. ` +
      'The generic and named JavaScript surfaces both cover the complete catalog.',
    '',
    'In a browser, use JavaScript for offline rendering or the packaged ' +
      '[AudioWorklet path](/dsp/getting-started/audioworklet/) for real-time processing. ' +
      'In Python, use the same model from an application, notebook, or the ' +
      '[CLI](/dsp/getting-started/cli/) for file and batch workflows.',
    '',
    '## From one effect to a reproducible pipeline',
    '',
    '[Chain JSON](/dsp/concepts/chain-and-presets/) is an ordered serial pipeline with ' +
      'strict semantic effect names and parameters. It is readable as a preset, accepted by ' +
      'both language bindings, and described by a public schema that humans and automation ' +
      'can validate before processing.',
    '',
    'When the routing itself is part of the program, the opt-in ' +
      '[Graph v1](/dsp/reference/graph-v1/) document describes parallel branches, additive ' +
      'merges, wet/dry and send/return shapes, and automatic delay compensation. It is a ' +
      'separate document type and does not change Chain v1.',
    '',
    'Offline calls begin with fresh DSP state. Streaming calls preserve history across ' +
      'blocks, including delay and reverb tails, and scheduled parameter events are part of ' +
      'that history. Seeded execution is repeatable when the input, sample rate, channel ' +
      'layout, Chain, seed, block boundaries, and event sequence are the same. See ' +
      '[Determinism](/dsp/concepts/determinism/) and ' +
      '[Streaming and events](/dsp/concepts/streaming-and-events/) for the exact contract.',
    '',
    '## Catalog-driven, inspectable behavior',
    '',
    'The generated [effect reference](/dsp/effects/) and machine-readable ' +
      '[catalog](/dsp/catalog/effects-v1.json) come from the binding catalog. Entries expose ' +
      'parameter types, defaults and ranges, channel and latency declarations, capability ' +
      'metadata, external-asset requirements, and whether an effect can generate output ' +
      'without input.',
    '',
    'Asset-backed effects use explicit resolver and ' +
      '[bundle](/dsp/concepts/assets-and-bundles/) contracts, including ETA1 assets and ' +
      'digest-addressed bundle records. Source-generating effects require an explicit frame ' +
      'count, while stateful effects make block and event history relevant. These behaviors ' +
      'are documented instead of being hidden behind a host application.',
    '',
    '## Practical paths',
    '',
    '- **ML and audio data:** start with [Python](/dsp/getting-started/python/) and the [augmentation recipe](/dsp/cookbook/ml-data-augmentation/).',
    '- **Web audio:** prototype offline with [JavaScript](/dsp/getting-started/javascript/), then move the same Chain to [AudioWorklet](/dsp/getting-started/audioworklet/).',
    '- **Agents and automation:** discover types through the public [catalog](/dsp/catalog/effects-v1.json), validate Chains with the [schema](/dsp/schemas/chain-v1.schema.json), and render through a normal library or CLI call.',
    '- **Research and teaching:** record the complete [reproducibility conditions](/dsp/concepts/determinism/#reproducible-experiment) alongside an experiment.',
    '- **Listening and batch workflows:** design a preset visually in the optional app or write Chain JSON directly, then render files with the [CLI batch path](/dsp/getting-started/cli/#batch-rendering).',
    '',
    '## What stays consistent {#library-strengths}',
    '',
    'The library, schemas, and examples are MIT licensed. Python and WebAssembly use one C++ ' +
      'core and one semantic catalog; seeded repeatability is defined by explicit execution ' +
      'conditions rather than by a vague promise. Generated reference pages and schemas make ' +
      'the contract inspectable, while [verification](/dsp/reference/verification/) and ' +
      '[release integrity](/dsp/reference/release-integrity/) document how packages, native ' +
      'artifacts, examples, and public pages are checked together.',
    '',
    '## Boundaries',
    '',
    'EffeTune DSP does not host VST/AU plugins, decode or encode audio in JavaScript, ' +
      'resample audio, or call ffmpeg. ' +
      'Ten analyzers and Tonal Balance EQ expose opt-in decoded observations, including Analog Meter ' +
      'loudness and true-peak readings; all other catalog ' +
      'telemetry remains metadata-only. ' +
      'MCP is not available for the DSP Library.',
    '',
    'See [Compatibility and boundaries](/dsp/reference/compatibility/) for supported runtimes, ' +
      'channel behavior, and the precise current surface.',
    '',
    'Package identities are `effetune` on PyPI and `@effetune/dsp` on npm. ' +
      'Source: [Frieve-A/effetune](https://github.com/Frieve-A/effetune). ' +
      'Canonical documentation: https://effetune.frieve.com/dsp/.',
    '',
    '## Continue',
    '',
    '[Concepts](/dsp/concepts/processing-model/) · [Compatibility](/dsp/reference/compatibility/) · ' +
      '[Verification](/dsp/reference/verification/) · [Release integrity](/dsp/reference/release-integrity/) · ' +
      '[FAQ](/dsp/faq/) · [Chain schema](/dsp/schemas/chain-v1.schema.json) · ' +
      '[Bundle schema](/dsp/schemas/bundle-v1.schema.json)',
    '',
    '## Links',
    '',
    '[Source Code](https://github.com/Frieve-A/effetune)',
    '',
    '[Support on Ko-fi](https://ko-fi.com/frievea)',
    ''
  ].join('\n');
}

function staticPages(sources) {
  const {
    catalog, convenienceExports, graphContract, npmPackage, routes
  } = sources;
  const version = npmPackage.version;
  const pythonSnippet = read(path.join(docsDataRoot, 'snippets', 'python-start.py'));
  const javascriptSnippet = read(path.join(
    docsDataRoot, 'snippets', 'javascript-start.mjs'
  ));
  const volumePythonSnippet = read(path.join(
    docsDataRoot, 'snippets', 'volume-automation.py'
  ));
  const volumeJavascriptSnippet = read(path.join(
    docsDataRoot, 'snippets', 'volume-automation.mjs'
  ));
  const pythonGraphSnippet = read(path.join(
    docsDataRoot, 'snippets', 'graph-start.py'
  ));
  const javascriptGraphSnippet = read(path.join(
    docsDataRoot, 'snippets', 'graph-start.mjs'
  ));
  const workletSnippet = read(path.join(
    docsDataRoot, 'snippets', 'audioworklet-start.js'
  ));
  const workletBootstrap = read(path.join(
    docsDataRoot, 'snippets', 'audioworklet-bootstrap.html'
  ));
  const cliGenerator = read(path.join(docsDataRoot, 'snippets', 'cli-start.py'));
  const batchSnippet = read(path.join(docsDataRoot, 'snippets', 'batch-render.py'));
  const researchSnippet = read(path.join(
    docsDataRoot, 'snippets', 'research-experiment.py'
  ));
  const visualSnippet = read(path.join(
    docsDataRoot, 'snippets', 'visual-editor-to-code.py'
  ));
  const assetPythonSnippet = read(path.join(
    docsDataRoot, 'snippets', 'asset-required-examples.py'
  ));
  const assetJavascriptSnippet = read(path.join(
    docsDataRoot, 'snippets', 'asset-required-examples.mjs'
  ));
  const assetFixtureSnippet = read(path.join(
    docsDataRoot, 'snippets', 'asset-fixtures.mjs'
  ));
  const bundlePackSnippet = read(path.join(
    docsDataRoot, 'snippets', 'bundle-pack.py'
  ));
  const bundleInteropSnippet = read(path.join(
    docsDataRoot, 'snippets', 'bundle-interop.mjs'
  ));
  const visualGolden = read(path.join(
    docsDataRoot, 'fixtures', 'visual-editor-golden-v0.1.json'
  ));
  const mlSnippet = read(path.join(
    docsDataRoot, 'snippets', 'ml-data-augmentation.py'
  ));
  const soundFontPythonSnippet = read(path.join(
    docsDataRoot, 'snippets', 'soundfont-player.py'
  ));
  const soundFontJavascriptSnippet = read(path.join(
    docsDataRoot, 'snippets', 'soundfont-player.mjs'
  ));
  const midiToWavPythonSnippet = read(path.join(
    docsDataRoot, 'snippets', 'midi-to-wav.py'
  ));
  const midiToWavJavascriptSnippet = read(path.join(
    docsDataRoot, 'snippets', 'midi-to-wav.mjs'
  ));
  const pages = new Map();
  const byId = routeMap(routes);
  const add = (id, body) => {
    const route = byId.get(id);
    if (!route || route.status !== 'launch' || route.raw || route.dynamic ||
        route.externalSource) {
      fail(`Static page route ${id} is not a generated launch page.`);
    }
    pages.set(
      routeOutput(routes, id),
      frontMatter(route.title, route.path) + `# ${route.title}\n\n${body.trim()}\n`
    );
  };

  const pythonPlatforms = `Python wheels require CPython 3.10 or newer; the \`cp312-abi3\`
wheel also covers newer CPython versions. Wheels are published for Windows x64
(\`win_amd64\`), Linux x86-64 with glibc 2.27 or newer (\`manylinux_2_27\`), and
macOS 15 or newer on Intel (\`x86_64\`) and Apple Silicon (\`arm64\`). There is no
source distribution and no musllinux, Linux ARM, or 32-bit wheel, so on other
systems pip reports \`No matching distribution found for effetune\`.`;

  add('python-start', `
Use this path to process a planar NumPy array.

${codeBlock('console', 'pip install effetune')}

${pythonPlatforms} Input must be C-contiguous
\`float32\` with shape \`(channels, frames)\`; the core does not resample.

Generated effect constructors and \`create_effect()\` accept Python
\`snake_case\` keywords:

${codeBlock('python', `import effetune as et

shift = et.PitchShifter(pitch_shift=3)
same_shift = et.create_effect("PitchShifter", pitch_shift=3)`)}

Chain JSON and scheduled event parameter objects use the semantic catalog name
\`pitchShift\`. The camelCase semantic name is not a Python constructor alias.

${codeBlock('python', pythonSnippet)}

Offline calls start with fresh state. Use \`Chain.stream()\` when filter history,
tails, or seeded random state must continue. See [Python API](/dsp/api/python/)
and [Determinism](/dsp/concepts/determinism/).

## Graph v1 quickstart

Graph v1 is opt-in routing for branching and merging. This complete example uses the
wet/dry recipe, processes once with fresh state, then opens a stateful static stream and
reads its prepared compile snapshot:

${codeBlock('python', pythonGraphSnippet)}

See [Graph v1](/dsp/reference/graph-v1/) for the document contract, conversion from a
Chain, capacity, and stable error fields.

## Reading an audio file

SoundFile returns \`(frames, channels)\`. Convert it explicitly to the library's
planar, C-contiguous \`float32\` layout:

${codeBlock('python', `import numpy as np
import soundfile as sf

decoded, sample_rate = sf.read("input.wav", dtype="float32", always_2d=True)
audio = np.ascontiguousarray(decoded.T, dtype=np.float32)
output = chain.process(audio, sample_rate=sample_rate)
sf.write("output.wav", output.T, sample_rate, subtype="FLOAT")`)}
`);

  add('javascript-start', `
Use this path for offline processing in Node.js or a browser module.

${codeBlock('console', 'npm install @effetune/dsp')}

The package is ESM-only. Save the example as \`start.mjs\` and run
\`node start.mjs\`, or set \`"type": "module"\` in the consumer's
\`package.json\`. CommonJS \`require()\` is not supported.

Node.js \`>=18\` is required. Chromium is acceptance-tested; other evergreen
browsers are designed for but not verified. The package accepts equal-length
\`Float32Array[]\` channels and does not decode, encode, or resample audio.
In Node.js, \`@effetune/dsp\` resolves after installation. In a browser, use a bundler
or an import map that maps the bare \`@effetune/dsp\` specifier to the package's
\`dist/index.js\`; serve that module and its relative WASM/metadata assets from the
same secure origin.

${codeBlock('js', javascriptSnippet)}

The generic \`createEffect(type)\`, Chain JSON, catalog, and generated named
class/factory exports all support every registered type.

Every input sample must be finite. Offline and streaming calls reject \`NaN\`,
\`Infinity\`, and \`-Infinity\` with \`ValidationError\` before native processing;
a rejected stream block does not change filter state.

## Graph v1 quickstart

Graph v1 is opt-in routing for branching and merging. This complete example uses the
wet/dry recipe, processes once with fresh state, then opens a stateful static stream and
reads its prepared compile snapshot:

${codeBlock('js', javascriptGraphSnippet)}

See [Graph v1](/dsp/reference/graph-v1/) for the document contract, conversion from a
Chain, capacity, and stable error fields.
`);

  add('audioworklet-start', `
Use this path to run the package-owned WASM processor in a browser audio graph.

${codeBlock('console', 'npm install @effetune/dsp')}

Serve the app over HTTPS or localhost. Direct \`file:\` loading is unsupported because
ordinary browser module, AudioWorklet, and WASM security rules generally reject it.
Start from a user gesture, keep processor/WASM/meta assets same-origin with correct MIME
types, and permit them in CSP.

## Browser audio

Copy the package's complete \`dist/\` directory to
\`/vendor/@effetune/dsp/dist/\`. This import map resolves the package's bare Worklet
specifier; the module script is the runnable Start below.

${codeBlock('html', workletBootstrap)}

${codeBlock('js', workletSnippet)}

By default, \`worklet-processor.js\`, \`assets/effetune-dsp.wasm\`,
\`assets/effetune-dsp.simd.wasm\`, and \`assets/effetune-dsp.meta.json\` resolve
beside the mapped \`dist/worklet.js\`. If a deployment rebases them, pass
\`processorUrl\`, \`wasmUrl\`, \`simdWasmUrl\`, and \`metaUrl\` in the third
\`EffeTuneNode.create\` options argument; each accepts a string or \`URL\`.

The example starts a 440 Hz oscillator after a user click and routes it through a
-6 dB Volume effect. [Verification](/dsp/reference/verification/) describes how the
AudioWorklet path is tested in Chromium.

## API

\`EffeTuneNode.create(context, chain, options)\` creates the node.
\`setParam(effectId, semanticName, value)\` applies an immediate update.
\`subscribe(callback)\` enables decoded analyzer telemetry on the first subscriber and
returns an unsubscribe function; \`unsubscribe(callback)\` removes it. Callbacks run on
the node side, never inside DSP processing. \`droppedTelemetryFrames\` reports loss.
\`reset()\` clears state and \`close()\` releases the worklet-side instance.
\`sendMidi(effectId, midi)\` sends one MIDI message to a
[SoundFont Player](/dsp/effects/soundfont-player/) at the start of the next block
(see [MIDI events](/dsp/concepts/streaming-and-events/#midi-events)).
Scheduled frame events belong to Python/JavaScript streams, not this Worklet API.
`);

  add('cli-start', `
Use this path to validate a Chain and render files with the Python package.

${codeBlock('console', 'pip install effetune')}

Save the following as \`start.py\` and run \`python start.py\`. It creates both
\`input.wav\` and \`volume.json\` without ffmpeg:

${codeBlock('python', cliGenerator)}

${codeBlock('console', `effetune chain validate volume.json
effetune render input.wav output.wav --preset volume.json
effetune preset inspect volume.json`)}

The CLI delegates codecs to SoundFile and does not resample, call ffmpeg, or report
loudness. It preserves the input sample rate and channel count.

## Batch rendering

The CLI has no special batch operation. Run this source from an empty directory. It
creates \`batch-demo/inputs\`, \`batch-demo/outputs\`, the Volume preset, two valid
WAV files, and one invalid WAV. It prints the one expected file failure, verifies that
both valid files were written, and exits successfully:

${codeBlock('python', batchSnippet)}

## API

| Command | Purpose and options |
|---|---|
| \`effetune render INPUT OUTPUT (--preset PRESET | --chain CHAIN) [--subtype SUBTYPE]\` | Render one file. \`PRESET\` accepts Chain JSON, a Bundle directory, or its \`bundle.json\`. \`CHAIN\` accepts a JSON string or JSON file. \`SUBTYPE\` is passed to SoundFile; for WAV, omission keeps its PCM_16 default and \`FLOAT\` writes 32-bit float. |
| \`effetune chain validate DOCUMENT\` | Validate canonical Chain v1 and runtime-only rules. |
| \`effetune preset inspect DOCUMENT\` | Print the materialized canonical Chain v1 document. |
| \`effetune bundle pack DOCUMENT DESTINATION [--asset REF=FILE ...]\` | Write a Bundle directory. Supply each referenced IR exactly once. |

Successful commands return 0. Argument errors and plain-language library failures return
non-zero; file-rendering scripts can handle one failure and continue with other files.
\`effetune render\` also prints a warning to standard error, while still exiting 0, when
the default output subtype reduces the input's precision (for example a 24-bit or float
input written as the WAV \`PCM_16\` default) and when the rendered peak exceeds full
scale and is therefore clipped by an integer PCM output. Passing \`--subtype\`
explicitly silences the precision warning; the clipping warning is independent of
\`--subtype\`, but it only fires when an integer PCM output actually clips the peak, so a
float output such as \`--subtype FLOAT\` never triggers it:

${codeBlock('console', `effetune: warning: PCM_24 input written as PCM_16 output; precision is reduced. Pass --subtype to keep more precision.
effetune: warning: rendered peak 3.184857 (+10.06 dBFS) exceeds full scale; samples were clipped by the PCM_16 output.`)}
`);

  add('processing-model', `
Audio uses planar channels and an explicit sample rate. Chain effects run serially in
array order. The caller owns decode, encode, resampling, and buffers. Offline processing
starts fresh; streams retain filter, delay, tail, and random history.

The JavaScript and AudioWorklet WebAssembly build adds a tiny alternating ±1e-19 signal
(about -380 dBFS) at the input of each enabled effect so that filters do not fall into
slow denormal arithmetic, and treats input samples smaller than about 4e-15 as zero
there. Silent input through an active effect therefore returns values near 1e-19 rather
than exact zeros. An empty Chain, or one whose effects are all disabled, returns its input
bit-exact. The native Python build flushes denormals instead and adds no such signal.

Chain is serial only. Branching, merging, and automatic delay compensation are available
through the opt-in [Graph v1](/dsp/reference/graph-v1/) model, which does not change
Chain v1.

Catalog latency badges are qualitative declarations. Python
\`Stream.latency_samples\` and JavaScript \`ChainStream.latencySamples\` expose the same
runtime aggregate. \`chain.latency_samples(sample_rate)\` in Python and
\`await chain.latencySamples({ sampleRate })\` in JavaScript report the same aggregate
without opening a stream, so offline
\`process()\` output can be phase-aligned.
\`graph.latency_samples(sample_rate)\` in Python and
\`await graph.latencySamples({ sampleRate })\` in JavaScript report
the prepared common-max Graph aggregate without opening a stream, and
\`GraphStream.latency_samples\` / \`GraphStream.latencySamples\` expose it on an open
stream.
\`EffeTuneNode.latencySamples\` exposes the cached real-time aggregate. Creation and
awaited \`setParam()\` or \`reset()\` calls update it before returning.

## Source-generating effects

The docs overlay explicitly marks types that can intentionally produce non-zero output
from zero input at an active setting and sample rate. The candidate-package gate runs
all ${catalog.effects.length} catalog types, using the same canonical assets as the public asset
examples where required. It requires the overlay, public catalog, and frozen
\`source-generation-v0.1.json\` member sets to match exactly, and treats a peak above
\`1e-7\` as generated output. Those effect pages carry a warning; the absence of that
mark is a fixture result for the selected settings, not proof that every possible future
setting is non-generating.

Adaptive Prediction needs audible input to learn before it can generate sound on its
own. Its fixture keeps one stream open while training, switching to Hold, and
processing zero input, then checks the final second for sustained output. A freshly
created or reset model remains silent in Hold without prior training.

Render a generator that needs no prior training by processing a zero input whose
frame count defines the rendered length:

${codeBlock('python', `rendered = chain.process(np.zeros((2, frames), np.float32), sample_rate=sr)`)}
`);

  add('determinism', `
Repeatability requires the same package version, backend/artifact bytes and digest,
OS/architecture/runtime, Chain, input bytes, sample rate, channel layout, offline or
stream mode, block schedule, execution seed, assets, and complete stream operation
history. Cross-version byte identity is not promised. Backend comparisons use frozen
golden tolerances rather than cross-backend byte identity.

The execution seed defaults to 0 and is an unsigned 32-bit integer. It is distinct from
an effect parameter such as \`BitCrusher.seed\`, whose catalog default is 11 and range is
0–1000.

## Reproducible experiment

The library has no standard experiment-manifest API. This source owns the complete experiment
record: wheel filename and twice-computed SHA-256, package and environment
versions, input construction and SHA-256, stream mode, parameters, seeds, each ordered
open/process/close operation, exact process block spans, and every output hash. It uses
\`SimpleJitter.rmsJitterNanoseconds = 100\`, stereo 48 kHz, 4096 frames, 256-frame
blocks, execution seed 0 for identical runs and 1 for the variant. Save the record
with \`--save-record\` and pass it back with \`--replay-record\`; the script reconstructs a new stream from that
record and requires identical input and output digests in the same environment.

${codeBlock('python', researchSnippet)}

Save the script above as \`research-experiment.py\`. Install the same version with \`pip install effetune==${version}\`, then download its
wheel file so the record can identify it. The wheel file name depends on your Python
version and platform, following \`effetune-${version}-<python tag>-<abi tag>-<platform tag>.whl\`;
for example, CPython 3.12 on Windows x64 downloads
\`effetune-${version}-cp312-abi3-win_amd64.whl\`. Use the file name that pip reports.
The first run saves the record with \`--save-record\`, which writes UTF-8 JSON
regardless of the shell, and the second run replays it:

${codeBlock('console', `pip download effetune==${version} --no-deps -d wheels
python research-experiment.py --wheel wheels/effetune-${version}-cp312-abi3-win_amd64.whl --save-record record.json
python research-experiment.py --wheel wheels/effetune-${version}-cp312-abi3-win_amd64.whl --replay-record record.json`)}
`);

  add('chain-and-presets', `
Chain v1 is an ordered serial list. Each item uses a unique optional ID, semantic type,
enabled flag, channel selector, semantic parameters, and optional asset references.
Unknown fields are rejected. EffeTune app presets with \`pipeline\` or \`plugins\` are a
different contract and require the explicit legacy importer.

The importer accepts app presets whose effects form one ordered serial path. It rejects
branched or multi-bus routing because flattening it into Chain v1 would change the
acoustic result. To migrate such a preset, first move or copy the desired effects into
one serial path in the app and export it again, or rebuild the branching with
[Graph v1](/dsp/reference/graph-v1/), or reproduce it in the host around separate Chains.

App presets containing an effect that the library drives from a required
caller-supplied precomputed impulse-response asset cannot be imported: \`FIR Crossover\`,
\`5Band FIR PEQ\`, \`Group Delay EQ\`, \`Group Delay PEQ\`, \`Room EQ\`, \`IR Reverb\`,
and \`Crosstalk Cancellation\`. The app's filter-design parameters have no conversion,
so the importer rejects the node with an \`EffectError\` naming the effect. Construct
such an effect directly and supply its asset.

## Visual editor to code

The example below imports an asset-free stereo app preset and
processes a fixed stereo input through the canonical Chain. The importer validates and
then discards the duplicate structural keys and display-only state that the app writes.
In Python, the import report lists a warning when it discards preset metadata such as
the name or timestamp, discards a few editor states such as compressor meter display, or
flattens Section structure. JavaScript \`importLegacyPreset()\` returns only the
ChainDocument, so it discards that metadata and flattens Sections without a warning. Any
other unknown field is an error; it is never silently dropped.

In the desktop app, build a pipeline containing only Volume at -6 dB, choose
**File > Export Preset...**, and save it as \`listening.effetune_preset\` in your
working directory (the export is named after the preset by default). Alternatively,
save the following example under that name:

${codeBlock('json', visualGolden)}

Run this Python example from the same directory. It checks that the imported
preset applies the expected gain to a short stereo signal:

${codeBlock('python', visualSnippet)}
`);

  add('streaming-and-events', `
Use streams for tails, filter history, stateful dynamics, and seeded random continuity.
Reproduction requires the exact input block list and every event's content, frame, and
order, including \`setParam\` and \`reset\` positions. Scheduled frame events are stream
operations. Close streams deterministically. Python exposes the aggregate
\`latency_samples\`; JavaScript exposes the same value as \`latencySamples\` on a
\`ChainStream\`. \`EffeTuneNode.latencySamples\` exposes the cached aggregate for
the AudioWorklet path.

Python and JavaScript event \`parameters\` are partial updates merged with the effect's
current semantic values. Frames are zero-based within that \`process()\` input. Events
must be in non-decreasing frame order; events sharing a frame are merged in supplied
order before that sample:

${codeBlock('python', `import numpy as np
import effetune as et

chain = et.Chain([et.Compressor(id="voice", threshold=-18, ratio=4)])
audio = np.full((2, 4800), 0.25, dtype=np.float32)
with chain.stream(48_000, channels=2) as stream:
    output = stream.process(audio, events=[
        {"frame": 0, "effectId": "voice", "parameters": {"threshold": -24}},
        {"frame": 0, "effectId": "voice", "parameters": {"ratio": 6}},
    ])`)}

A scheduled event updates the semantic target at its frame; the event mechanism
itself generates no ramp. Each effect's own smoothing can still delay the audible
transition to that target. Scheduling small events does not bypass that smoothing
or guarantee an exact sample-by-sample automation curve.

An open stream or AudioWorklet accepts only values the native parameter commit can
apply immediately. Open a new stream after changing any \`BassManagement\` parameter
other than \`bassGain\`, \`lfeGain\`, and \`headroom\` (including \`phase\`, \`taps\`, \`roles\`,
\`routes\`, \`subs\`, \`frequencies\`, \`slopes\`, \`routeInversions\`, \`lfeLowpass\`,
\`lfeFrequency\`, and \`lfeSlope\`), or after changing \`IRReverb.channelMode\`,
\`latency\`, or \`convolutionRate\`; \`FIRCrossover.bandCount\`, \`latencyMode\`, or
\`filterDelaySamples\`; or \`latencyMode\` / \`filterDelaySamples\` on
\`FiveBandFIRPEQ\`, \`GroupDelayEQ\`, \`GroupDelayPEQ\`, \`HeadphoneEQ\`, \`CrosstalkCancellation\`, or
\`RoomEQ\`. Live updates to those
asset-configuration parameters raise \`ValidationError\` before processing or posting
a Worklet command.

## MIDI events

[SoundFont Player](/dsp/effects/soundfont-player/) plays MIDI events placed in the same
\`events\` array. A MIDI event is \`{frame, effectId, midi: [status, data1, data2]}\`
and carries \`midi\` instead of \`parameters\`. \`midi\` takes the raw message bytes:
a JavaScript array or \`Uint8Array\`, or a Python list, tuple, \`bytes\`, or
\`bytearray\`. The \`midi\` helpers (\`midi.noteOn()\` in JavaScript,
\`effetune.midi.note_on()\` in Python, and so on) build these messages. Note on, note
off, control change, program change (two or three bytes), and pitch bend are played.
Aftertouch and system messages are ignored, so raw Web MIDI data can be passed
unchanged; a malformed message raises \`ValidationError\`. The player follows all
16 channels by default. Use \`midiChannel\` to select one channel or
\`midiChannelsOff\` to exclude individual channels. Each segment of
\`blockSize\` frames (Python: \`block_size\`) accepts up to 4096 MIDI
events per effect; if a segment has more, spread the events over more frames or use
a smaller block size.

This example plays middle C for half a second with the bank prepared in
[SoundFont banks](/dsp/concepts/assets-and-bundles/#soundfont-banks):

${codeBlock('python', soundFontPythonSnippet)}

${codeBlock('js', soundFontJavascriptSnippet)}

For real-time playback in a browser, send MIDI bytes to an open \`EffeTuneNode\`
with \`sendMidi(effectId, midi)\`. The message is applied at the start of the next
audio block, so its timing follows the block size rather than a frame position.
This example loads a prepared bank served next to the page and forwards Web MIDI
input to the player:

${codeBlock('js', `import { SoundFontBank } from '@effetune/dsp';
import { EffeTuneNode } from '@effetune/dsp/worklet';

const context = new AudioContext();
const response = await fetch('piano.etsf');
const bank = SoundFontBank.fromBytes(await response.arrayBuffer());
const node = await EffeTuneNode.create(context, {
  version: 1,
  chain: [{ id: 'piano', type: 'SoundFontPlayer', parameters: {}, assets: { soundFont: 'piano' } }]
}, { assetResolver: () => bank });
node.connect(context.destination);

const access = await navigator.requestMIDIAccess();
for (const input of access.inputs.values()) {
  input.onmidimessage = message => node.sendMidi('piano', message.data);
}
// Browsers start audio only after a user gesture.
document.addEventListener('click', () => context.resume(), { once: true });`)}

Graph processing and one-shot \`Effect.process\` do not accept MIDI events; use a
stream or an \`EffeTuneNode\`. To render a Standard MIDI File, see
[MIDI to WAV](/dsp/cookbook/midi-to-wav/).

## Processing a file in blocks

A frame-direction slice of a multi-channel planar array, such as
\`audio[:, start:stop]\`, is a non-contiguous view, so copy each block before passing it
to the stream. Mono arrays stay contiguous under the same slice, and the copy is a
no-op for them, so the pattern below is correct for any channel count:

${codeBlock('python', `with chain.stream(sample_rate, channels=audio.shape[0]) as stream:
    blocks = [
        stream.process(np.ascontiguousarray(audio[:, start:start + 4096]))
        for start in range(0, audio.shape[1], 4096)
    ]
output = np.concatenate(blocks, axis=1)`)}

Passing a non-contiguous view directly raises \`ValidationError\` with the same guidance.

## Volume automation

\`Volume\` applies its initial gain immediately. After processing has started,
each target update makes a linear-in-gain transition lasting
\`ceil(sampleRate * 0.005)\` samples. At 48 kHz this is 240 samples (5 ms).
The first interpolation step is applied at the event frame, and the target is
reached at \`eventFrame + 239\`. A target received before the transition finishes
starts another 240-sample transition from the current gain. This behavior also
applies to JavaScript \`setParam\`; it is not an interpolation between dB values.

These complete examples reduce a constant 0.25 input from 0 dB to -6 dB at
frame 128, then to -12 dB at frame 608. The output remains 0.25 through frame 127,
is about 0.2494804 at frame 128, reaches about 0.1252968 at frame 367, and reaches
about 0.0627972 at frame 847. The targets are 10 ms apart, leaving 5 ms at each
settled level before the next transition. Internal 128-frame blocks do not change
those positions.

${codeBlock('python', volumePythonSnippet)}

${codeBlock('js', volumeJavascriptSnippet)}
`);

  add('assets-and-bundles', `
## Asset-required effects

\`CrosstalkCancellation\`, \`FIRCrossover\`, \`FiveBandFIRPEQ\`, \`GroupDelayEQ\`, \`GroupDelayPEQ\`, \`HeadphoneEQ\`,
\`IRReverb\`, and \`RoomEQ\` require \`assets.impulseResponse\`. The resolver returns Python \`AssetData\` or
deterministic ETA1 bytes/\`{bytes, format}\` in JavaScript. It never relies on
repository fixtures. \`SoundFontPlayer\` requires \`assets.soundFont\` instead; see
[SoundFont banks](#soundfont-banks).

${assetRequirementsTable()}

FIR filter effects take finished coefficients at the processing sample rate; the
library does not design filters or resample assets. IR Reverb takes an IR at the rate
its \`convolutionRate\` selects. Each effect page lists the rate, latency, and
\`filterDelaySamples\` rules under **Asset requirements**.

[Bass Management](/dsp/effects/bass-management/) requires a low-pass asset only
for configured Linear routing with Managed inputs or low-pass-filtered LFE inputs;
see its effect page for the coefficient layout and an executable example.

The examples below run each effect with two distinct caller-owned IRs and require
finite, non-zero, different output. The FIR Crossover example uses two bands, so it
processes four lanes.

Bundle v1 combines Chain JSON with external ETA1 manifests. Python
\`Bundle.pack()\` writes a deterministic directory bundle, and
\`effetune bundle pack CHAIN DESTINATION --asset ID=FILE\` provides the same writer for
decoded IR audio files. Payloads are SHA-256 and size checked, with a 32 MiB cap. ETA1
is little-endian planar float32 with a 32-byte header, optional 12-byte matrix paths,
and explicit rate/channel/topology metadata. ZIP is not part of Bundle v1.

Programmatic and CLI bundle writing:

${codeBlock('python', bundlePackSnippet)}

${codeBlock('console', `effetune bundle pack room-chain.json cli-bundle --asset room-ir=room-ir.wav
effetune render input.wav convolved.wav --preset cli-bundle --subtype FLOAT`)}

\`--preset cli-bundle/bundle.json\` is equivalent to the Bundle-directory form above.
For WAV output, omitting \`--subtype\` keeps SoundFile's PCM_16 default; use
\`--subtype FLOAT\` when the rendered samples must remain 32-bit floating point.

JavaScript loads the same directory by passing \`bundle.json\` to \`createChain()\` with an
\`assetResolver\` that reads each manifest reference relative to the Bundle directory.
This example reads the \`python-bundle\` directory written above:

${codeBlock('js', bundleInteropSnippet)}

Python \`AssetData\` examples for the required-asset effects listed above:

${codeBlock('python', assetPythonSnippet)}

Use the public \`encodeEta1()\` helper to encode deterministic JavaScript IR data:

${codeBlock('js', assetFixtureSnippet)}

Then run the JavaScript resolver examples for the same effects:

${codeBlock('js', assetJavascriptSnippet)}

## SoundFont banks

[SoundFont Player](/dsp/effects/soundfont-player/) takes an instrument bank as
\`assets.soundFont\`. Prepare an SF2 file, or an SFZ file with WAV, AIFF, or FLAC
samples, into an ETSF1 bank once with the JavaScript package. Node.js cannot prepare
SF3 files or SFZ files with Ogg samples; prepare those in a browser, where
\`prepareSoundFont()\` decodes them with the browser's own audio decoder, so the browser
must support Ogg Vorbis.

${codeBlock('console', 'npx -p @effetune/dsp effetune-soundfont prepare piano.sf2 piano.etsf')}

A bank larger than 256 MiB, such as a full General MIDI set, needs
\`--max-bytes <bytes>\` (1 GiB at most).

In JavaScript, \`prepareSoundFont(source, { maxBytes })\` accepts SF2 bytes, an
\`.sf2\` or \`.sfz\` path in Node.js, or \`{ selectedPath, files }\` for an SFZ with its
sample files. An SFZ path reads samples only from within the SFZ file's folder; for an
SFZ that refers to samples such as \`../Samples/\`, pass a folder that contains both as
\`{ root }\` (\`--root <folder>\` on the command line). If a sample file cannot be
found, preparation fails with an \`AssetError\` that names it. \`bank.toBytes()\` writes
ETSF1 and \`SoundFontBank.fromBytes()\` reads it back. Python reads ETSF1 only, with
\`effetune.SoundFontBank.load(path_or_bytes)\`.

The whole bank stays in memory while it is used, so playback never waits for
sample data. A bank larger than \`maxBytes\` (256 MiB by default, 1 GiB at most) is
rejected; raise \`maxBytes\` for a larger bank.

Return the bank from the asset resolver, as with an impulse response. Bundle v1
cannot contain SoundFont banks, so keep the ETSF1 file next to the Chain JSON and
resolve it yourself. [MIDI events](/dsp/concepts/streaming-and-events/#midi-events)
shows complete examples that play a prepared bank.
`);

  add('ml-data-augmentation', `
**Goal:** create repeatable seeded audio degradation without using the EffeTune app.
Install the published package with \`pip install effetune\`; the example generates its
own input signal.

${codeBlock('python', mlSnippet)}

The same seed must produce byte-identical float32 output in the same installed artifact
and environment. The different seed must change output. All output must remain finite
and within [-1, 1].
`);

  add('midi-to-wav', `
**Goal:** render a Standard MIDI File through a SoundFont bank into a WAV file.
Prepare the bank first as described in
[SoundFont banks](/dsp/concepts/assets-and-bundles/#soundfont-banks).

Both examples convert the song into
[MIDI events](/dsp/concepts/streaming-and-events/#midi-events) with sample frame
positions, then stream silence through \`SoundFontPlayer\` one second at a time and
hand each block the events that fall inside it. Three seconds of silence after the
last event let the final notes release. Each block stays well under the limit of
4096 MIDI events per effect in each \`blockSize\` (Python: \`block_size\`) frame segment;
for a very dense song, use a smaller block size. The player is set to -6 dB
(\`outputGain\`) for headroom because the WAV is written as 16-bit integers; lower
\`outputGain\` further if the render clips.

The Python example reads the song with [mido](https://mido.readthedocs.io/)
(\`pip install effetune mido\`) and runs as
\`python midi_to_wav.py song.mid piano.etsf song.wav\`:

${codeBlock('python', midiToWavPythonSnippet)}

The JavaScript example includes a small SMF reader; any MIDI parser that yields the
same frame and byte pairs works. Run it as
\`node midi-to-wav.mjs song.mid piano.etsf song.wav\`:

${codeBlock('js', midiToWavJavascriptSnippet)}
`);

  add('schema-driven-agent', `
**Goal:** create only documented Chain JSON and render it without inventing effect or
parameter names.

1. Read the [public effect catalog](/dsp/catalog/effects-v1.json).
2. Constrain output with the [Chain v1 schema](/dsp/schemas/chain-v1.schema.json).
3. Run \`effetune chain validate chain.json\`.
4. Run \`effetune render input.wav output.wav --preset chain.json\`.

Runtime validation still enforces duplicate IDs, assets, and cross-field rules. MCP,
resampling, and ffmpeg tools are not available through this API. Loudness and true-peak
readings are available only as \`AnalogMeter\` telemetry, not as standalone tools.
`);

  add('python-api', `
${codeBlock('console', 'pip install effetune')}

These signatures summarize the typed public surface. The installed \`py.typed\`
package and generated effect stubs remain authoritative for individual effect options;
the ${catalog.effects.length} effect signatures are not repeated here.

## Effect names and constructor keywords

Generated effect constructors and \`create_effect()\` accept Python \`snake_case\`
keywords. Chain JSON, scheduled event parameter objects, and the machine-readable
catalog keep their semantic names:

${codeBlock('python', `shift = PitchShifter(pitch_shift=3)
same_shift = create_effect("PitchShifter", pitch_shift=3)

chain_document = {
    "version": 1,
    "chain": [{
        "type": "PitchShifter",
        "parameters": {"pitchShift": 3},
    }],
}`)}

\`pitchShift\` is not an alias for the \`pitch_shift\` constructor keyword. Every
effect page lists both names directly from the generated catalog.
\`GraphStream.set_param()\` also takes the semantic catalog name (camelCase, for example
\`dryLevel\`), not the snake_case constructor keyword.

## Chain

${codeBlock('python', `Chain(effects: Iterable[Effect] = (), *, asset_resolver: AssetResolver | None = None)
Chain.from_preset(source: Any, *, asset_resolver: AssetResolver | None = None) -> Chain
Chain.from_legacy_preset(source: Any, *, asset_resolver: AssetResolver | None = None) -> tuple[Chain, LegacyImportReport]
Chain.from_bundle(source: str) -> Chain

chain.to_dict() -> dict[str, Any]
chain.process(
    audio: np.ndarray,
    *,
    sample_rate: float,
    seed: int = 0,
    block_size: int = 128,
    asset_resolver: AssetResolver | None = None,
    on_telemetry: Callable[[TelemetryFrame], None] | None = None,
) -> np.ndarray
chain(audio: np.ndarray, sample_rate: float, **options) -> np.ndarray
chain.stream(
    sample_rate: float,
    *,
    channels: int,
    block_size: int = 128,
    seed: int = 0,
    asset_resolver: AssetResolver | None = None,
    on_telemetry: Callable[[TelemetryFrame], None] | None = None,
) -> Stream
chain.latency_samples(
    sample_rate: float,
    *,
    channels: int = 2,
    block_size: int = 128,
    asset_resolver: AssetResolver | None = None,
) -> int`)}

\`process()\` returns a new planar, C-contiguous \`float32\` array and starts fresh
state. \`stream()\` returns a stateful context. \`from_bundle()\` accepts a Bundle
directory or its \`bundle.json\`.

\`latency_samples()\` reports the same aggregate an opened stream would report for that
sample rate and channel layout, without processing audio. Offline \`process()\` output is
not latency-compensated, so use this value to align it against the input.

## Graph and GraphStream

${codeBlock('python', `Graph(document: Any, *, asset_resolver: AssetResolver | None = None)
Graph.from_dict(document: Mapping[str, Any], *, asset_resolver: AssetResolver | None = None) -> Graph
Graph.load(json_text: str, *, asset_resolver: AssetResolver | None = None) -> Graph
Graph.from_chain(chain: Chain, *, asset_resolver: AssetResolver | None = None) -> Graph
Graph.wet_dry(effect: Effect | Mapping[str, Any], *, wet: float = 1.0,
              dry: float = 1.0, node_id: str | None = None,
              input_id: str = "input", output_id: str = "output",
              asset_resolver: AssetResolver | None = None) -> Graph
Graph.send_return(effect: Effect | Mapping[str, Any], *, send: float = 1.0,
                  return_gain: float = 1.0, node_id: str | None = None,
                  input_id: str = "input", output_id: str = "output",
                  asset_resolver: AssetResolver | None = None) -> Graph

graph.to_dict() -> dict[str, Any]
graph.serialize(*, indent: int | None = None) -> str
graph.nodes: tuple[dict[str, Any], ...]
graph.edges: tuple[dict[str, Any], ...]
graph.to_chain() -> Chain
graph.get_node(node_id: str) -> dict[str, Any] | None
graph.get_edge(edge_id: str) -> dict[str, Any] | None
graph.incoming(endpoint_id: str) -> tuple[dict[str, Any], ...]
graph.outgoing(endpoint_id: str) -> tuple[dict[str, Any], ...]
graph.structural_snapshot() -> dict[str, Any]
graph.visualization_snapshot() -> dict[str, Any]
graph.process(audio: np.ndarray, *, sample_rate: float, seed: int = 0,
              block_size: int = 128, asset_resolver: AssetResolver | None = None) -> np.ndarray
graph.latency_samples(sample_rate: float, *, channels: int = 2,
                      block_size: int = 128,
                      asset_resolver: AssetResolver | None = None) -> int
graph.stream(sample_rate: float, *, channels: int, block_size: int = 128,
             seed: int = 0,
             asset_resolver: AssetResolver | None = None) -> GraphStream
graph.close() -> None

graph_stream.graph: dict[str, Any]
graph_stream.closed: bool
graph_stream.latency_samples: int
graph_stream.compile_snapshot: dict[str, Any]
graph_stream.visualization_snapshot() -> dict[str, Any]
graph_stream.set_param(node_id: str, parameter_name: str, value: Any) -> GraphStream
graph_stream.process(audio: np.ndarray) -> np.ndarray
graph_stream.reset() -> GraphStream
graph_stream.close() -> None

wet_dry_graph_document(effect, *, wet=1.0, dry=1.0, node_id=None,
                       input_id="input", output_id="output") -> dict[str, Any]
send_return_graph_document(effect, *, send=1.0, return_gain=1.0, node_id=None,
                           input_id="input", output_id="output") -> dict[str, Any]`)}

\`wet_dry_graph_document()\` and \`send_return_graph_document()\` are the module-level
equivalents that return the same canonical documents \`Graph.wet_dry()\` and
\`Graph.send_return()\` build from; their canonical IDs are listed in
[Graph v1](/dsp/reference/graph-v1/#recipes). \`node_id\` defaults to the effect's own ID
and falls back to \`wet\` or \`return\`; \`input_id\` and \`output_id\` default to
\`input\` and \`output\`.

\`Graph.load()\` reads Graph JSON text, not a file path or URL. \`to_dict()\`, query
results, and snapshots are caller-owned copies; treat snapshots as read-only diagnostics.
\`to_chain()\` accepts only an empty Graph or one serial path whose edges all use identity
controls; it returns a new \`Chain\`. A GraphStream is a context manager: entering returns
the open stream and exiting closes it. \`closed\` remains readable after close; processing,
resetting, parameter updates, and runtime-property inspection then raise \`StateError\`.
\`process()\` uses fresh state by opening and closing a stream internally. Graph stream
preparation performs native instance/asset preparation and graph compilation, so it can
fail after the document has already loaded. \`GraphStream.process()\` accepts only audio
and has no \`events=\` keyword; supplying one raises a plain Python \`TypeError\`, which is
outside the \`EffeTuneError\` hierarchy. The JavaScript surface instead raises
\`ValidationError\` for a second options argument. Call \`set_param()\` only between
process calls; an update outside the stream-safe allowlist raises \`ValidationError\` with
\`GRAPH_RECONFIGURATION_REQUIRED\`. An unknown node ID raises
\`GRAPH_DOCUMENT_REFERENCE\` and a value the catalog rejects raises
\`GRAPH_DOCUMENT_PARAMETER\`, both as \`ValidationError\`. \`reset()\` restores initial
parameters and state, and \`close()\` is idempotent.

## Stream

${codeBlock('python', `stream.process(
    audio: np.ndarray,
    *,
    events: Iterable[Mapping[str, object]] = (),
) -> np.ndarray
stream.subscribe(callback: Callable[[TelemetryFrame], None]) -> Callable[[], bool]
stream.unsubscribe(callback: Callable[[TelemetryFrame], None]) -> bool
stream.reset() -> None
stream.close() -> None

stream.closed: bool
stream.latency_samples: int
stream.dropped_telemetry_frames: int`)}

Each event has \`frame\`, \`effectId\`, and either \`parameters\` or \`midi\`. Event
parameter objects are partial updates. Events use zero-based frames relative to
the current input, must be in non-decreasing frame order, and merge in supplied order
when several share a frame. A Stream is a context manager; processing, resetting, or
inspecting runtime properties after close raises \`StateError\`.
Asset-configuration parameters listed under
[Streaming and events](/dsp/concepts/streaming-and-events/) require a newly opened
stream.

\`midi\` events drive MIDI effects such as
[SoundFont Player](/dsp/effects/soundfont-player/). The \`effetune.midi\` helpers build
one message each; channels are zero-based (0 to 15):

${codeBlock('python', `midi.note_on(channel: int, note: int, velocity: int) -> list[int]
midi.note_off(channel: int, note: int, velocity: int = 0) -> list[int]
midi.control_change(channel: int, controller: int, value: int) -> list[int]
midi.pitch_bend(channel: int, value14: int) -> list[int]  # 8192 is the centre
midi.program_change(channel: int, program: int) -> list[int]

stream.process(audio, events=[
    {"frame": 0, "effectId": "piano", "midi": midi.note_on(0, 60, 100)},
])`)}

A \`midi\` value can also be raw bytes as a list, tuple, \`bytes\`, or \`bytearray\`;
see [MIDI events](/dsp/concepts/streaming-and-events/#midi-events).

## Assets and bundles

${codeBlock('python', `AssetData(
    samples: np.ndarray,
    sample_rate: int,
    kind: str = "impulseResponse",
    topology: str = "automatic",
    paths: tuple[ConvolutionPath, ...] = (),
    input_count: int | None = None,
)
ConvolutionPath(input_slot: int, output_slot: int, ir_channel: int)

Bundle.load(source: str | Path) -> Bundle
Bundle.pack(
    destination: str | Path,
    chain: Mapping[str, Any],
    assets: Mapping[str, AssetData | Mapping[str, Any]],
) -> Bundle
bundle.manifest: Mapping[str, Any]
bundle.chain_document: Mapping[str, Any]
bundle.resolver(reference: str) -> AssetData | None

SoundFontBank.load(source: str | PathLike | bytes | bytearray | memoryview) -> SoundFontBank
bank.payload: bytes
bank.pages: tuple[SoundFontPage, ...]

AssetResolver = Callable[[str], AssetData | SoundFontBank | Mapping[str, Any] | None]`)}

\`AssetData.samples\` must be finite, planar, C-contiguous \`float32\`. Bundle methods
raise \`ValidationError\` for documents/paths and \`AssetError\` for missing, malformed,
oversized, or unverifiable IR assets.

\`SoundFontBank.load()\` reads a prepared \`.etsf\` bank, not an SF2, SF3, or SFZ file;
see [SoundFont banks](/dsp/concepts/assets-and-bundles/#soundfont-banks). Return the
bank from an asset resolver for a SoundFont Player's \`soundFont\` reference.

## Telemetry and catalog

\`Chain.process(..., on_telemetry=callback)\`, \`Chain.stream(...,
on_telemetry=callback)\`, and Stream subscriptions deliver decoded
\`TelemetryFrame\` subclasses. See [Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry)
for exact frame fields.

\`EFFECT_METADATA\` is the machine-readable catalog, \`EFFECT_CLASSES\` maps all ${catalog.effects.length}
semantic names to their classes, and
\`create_effect(effect_type: str, **options: object) -> Effect\` is the generic
constructor. \`Stream.latency_samples\` is the live aggregate, distinct from catalog
latency declarations.

## Errors

\`ValidationError\` covers audio, document, event, and option validation;
\`EffectError\` covers unknown effects; \`AssetError\` covers assets and bundles;
\`EffeTuneRuntimeError\` covers backend failures; and \`StateError\` covers invalid
lifecycle operations. All derive from \`EffeTuneError\`.
`);

  add('javascript-api', `
${codeBlock('console', 'npm install @effetune/dsp')}

The package is ESM-only. These signatures follow the shipped \`index.d.ts\` and
\`worklet.d.ts\`. The generated declarations remain authoritative for individual
effect options; the ${convenienceExports.exports.length} named class/factory pairs are
not repeated here.

## Chain creation and offline processing

${codeBlock('ts', `createChain(
  input: string | ChainDocumentInput | BundleDocument |
    readonly (Effect | ChainEffectInput)[],
  options?: CreateChainOptions
): Promise<Chain>

class Chain {
  readonly preset: ChainDocument
  readonly effects: readonly ChainEffect[]
  setParam(effectId: string, parameterName: string, value: unknown): this
  reset(): this
  prewarm(options: PrewarmOptions): Promise<this>
  latencySamples(options: {
    sampleRate: number
    channels?: number
    blockSize?: number
  }): Promise<number>
  stream(options: StreamOptions): Promise<ChainStream>
  process(
    audio: readonly Float32Array[],
    options: ProcessOptions
  ): Promise<Float32Array[]>
  close(): void
}`)}

\`ProcessOptions\` requires \`sampleRate\` and optionally accepts \`seed\`,
\`blockSize\`, and \`onTelemetry\`. \`CreateChainOptions\` and \`CreateGraphOptions\`
accept \`assetResolver\` (see [Assets and bundles](/dsp/concepts/assets-and-bundles/))
plus these \`ArtifactOptions\`, which choose and load the WebAssembly module. The
defaults suit Node.js and a browser that serves the package's \`dist/\` directory
unchanged; set the URLs when a bundler or CDN moves the \`assets/\` files.

| Option | Default | Meaning |
|---|---|---|
| \`variant\` | \`'auto'\` | \`'auto'\` uses the SIMD module when the runtime supports WebAssembly SIMD and the baseline module otherwise. \`'baseline'\` always uses the baseline module. \`'simd'\` throws \`EffeTuneRuntimeError\` when SIMD is unsupported |
| \`wasmUrl\` | Package \`assets/effetune-dsp.wasm\` | URL of the baseline module |
| \`simdWasmUrl\` | Package \`assets/effetune-dsp.simd.wasm\` | URL of the SIMD module |
| \`metaUrl\` | Package \`assets/effetune-dsp.meta.json\` | URL of the metadata file that must match the module |
| \`fetch\` | \`globalThis.fetch\` | Function used to load \`http:\` and \`https:\` URLs; \`file:\` URLs are read from disk in Node.js |
| \`webAssembly\` | \`globalThis.WebAssembly\` | WebAssembly implementation used to compile the module |
| \`cache\` | \`true\` | Reuses a compiled module for the same variant and URLs within the page or process. \`false\`, a custom \`fetch\`, or a custom \`webAssembly\` disables reuse |

Relative URLs resolve against the package module. Plain \`http:\` URLs are accepted only
from the module's own origin or localhost; other origins require HTTPS. Offline processing
returns newly owned channels with fresh state. All input channels must have equal
length, and every sample must be finite; non-finite input raises \`ValidationError\`
before native state is reached.

\`latencySamples()\` takes the same option shape as \`prewarm()\` without a seed
(\`channels\` defaults to 2 and \`blockSize\` to 128) and resolves to the aggregate an
opened stream would report for that rate and layout, without processing audio. Offline
\`process()\` output is not latency-compensated, so use this value to align it.

## Graph and GraphStream

${codeBlock('ts', `createGraph(
  input: string | GraphDocumentInput,
  options?: CreateGraphOptions
): Promise<Graph>

class Graph {
  static load(input: string | GraphDocumentInput, options?: CreateGraphOptions): Promise<Graph>
  static fromChain(chain: Chain | ChainDocumentInput |
                   readonly (Effect | ChainEffectInput)[],
                   options?: CreateGraphOptions): Promise<Graph>
  static wetDry(effect: Effect | ChainEffectInput, options?: WetDryGraphOptions): GraphDocument
  static sendReturn(effect: Effect | ChainEffectInput, options?: SendReturnGraphOptions): GraphDocument
  readonly nodes: readonly GraphNode[]
  readonly edges: readonly GraphEdge[]
  toJSON(): GraphDocument
  toChain(): ChainDocument
  serialize(space?: number): string
  getNode(id: string): GraphNode | null
  getEdge(id: string): GraphEdge | null
  incoming(id: string): readonly GraphEdge[]
  outgoing(id: string): readonly GraphEdge[]
  structuralSnapshot(): GraphStructuralSnapshot
  visualizationSnapshot(): GraphVisualizationSnapshot
  process(audio: readonly Float32Array[], options: GraphProcessOptions): Promise<Float32Array[]>
  latencySamples(options: LatencyOptions): Promise<number>
  stream(options: GraphStreamOptions): Promise<GraphStream>
  close(): void
}

interface GraphStream {
  readonly graph: GraphDocument
  readonly latencySamples: number
  readonly compileSnapshot: GraphCompileSnapshot
  visualizationSnapshot(): GraphVisualizationSnapshot
  setParam(nodeId: string, parameterName: string, value: unknown): this
  process(audio: readonly Float32Array[]): Promise<Float32Array[]>
  reset(): this
  close(): void
}

interface GraphStructuralSnapshot {
  readonly document: GraphDocument
  readonly topologicalOrder: readonly string[]
  readonly incoming: Readonly<Record<string, readonly string[]>>
  readonly outgoing: Readonly<Record<string, readonly string[]>>
}`)}

${codeBlock('ts', `interface GraphProcessOptions {
  sampleRate: number
  seed?: number      // 0
  blockSize?: number // 128
}

interface GraphStreamOptions extends GraphProcessOptions {
  channels?: number  // 2
}

interface GraphRecipeOptions {
  nodeId?: string   // the effect's own id, else "wet" / "return"
  inputId?: string  // "input"
  outputId?: string // "output"
}

interface WetDryGraphOptions extends GraphRecipeOptions {
  wet?: number // 1
  dry?: number // 1
}

interface SendReturnGraphOptions extends GraphRecipeOptions {
  send?: number       // 1
  returnGain?: number // 1
}`)}

The trailing comments show the defaults. \`wet\`, \`dry\`, \`send\`, and \`returnGain\`
become the linear gains on the edges emitted by each recipe. The recipe helpers return a
document rather than a \`Graph\`; see [Graph v1](/dsp/reference/graph-v1/#recipes) for
the canonical node and edge IDs.

When the \`Graph.load()\` input is a string it is Graph JSON text, not a file path or
URL. \`toJSON()\`, query results, and snapshots are caller-owned copies; treat snapshots
as read-only diagnostics. \`toChain()\` accepts only an empty Graph or one serial path
whose edges all use identity controls; it returns a new Chain document. \`process()\`
uses fresh state by opening and closing a stream
internally. For a nonempty graph, \`createGraph()\` / \`Graph.load()\` validate the
document and load the selected DSP artifact; \`stream()\` then prepares native instances
and assets and compiles the graph, so either phase can fail. \`GraphStream.process()\`
accepts only audio: passing options, including \`events\`, raises \`ValidationError\`
because scheduled events are not supported. Call \`setParam()\` only between awaited
process calls; an update outside the stream-safe allowlist raises \`ValidationError\`
with \`GRAPH_RECONFIGURATION_REQUIRED\`. An unknown node ID raises
\`GRAPH_DOCUMENT_REFERENCE\` and a value the catalog rejects raises
\`GRAPH_DOCUMENT_PARAMETER\`, both as \`ValidationError\`. \`reset()\` restores initial
parameters and state, and \`close()\` is idempotent.

## Stateful stream

${codeBlock('ts', `interface ChainStream {
  readonly preset: ChainDocument
  readonly effects: readonly ChainEffect[]
  readonly latencySamples: number
  readonly droppedTelemetryFrames: number
  subscribe(callback: TelemetryCallback): () => void
  unsubscribe(callback: TelemetryCallback): boolean
  setParam(effectId: string, parameterName: string, value: unknown): this
  reset(): this
  process(
    audio: readonly Float32Array[],
    options?: StreamProcessOptions
  ): Promise<Float32Array[]>
  close(): void
}

interface StreamProcessOptions {
  events?: readonly (ParameterEvent | MidiEvent)[]
}
interface ParameterEvent {
  frame: number
  effectId: string
  parameters: Record<string, unknown>
}
interface MidiEvent {
  frame: number
  effectId: string
  midi: MidiMessage
}
type MidiMessage = readonly number[] | Uint8Array`)}

\`StreamOptions\` requires \`sampleRate\` and optionally accepts \`channels\`,
\`seed\`, \`blockSize\`, and \`onTelemetry\`. Event frames are zero-based within the
current block. Event parameter objects are partial updates applied in input order;
\`midi\` events drive MIDI effects such as
[SoundFont Player](/dsp/effects/soundfont-player/) (see
[MIDI events](/dsp/concepts/streaming-and-events/#midi-events)). Rejected non-finite blocks do not change stream state.
\`latencySamples\` is the live aggregate and is numerically symmetric with Python
\`Stream.latency_samples\`. Asset-configuration parameters listed under
[Streaming and events](/dsp/concepts/streaming-and-events/) require a newly opened
stream and are rejected before processing.

## SoundFont banks and MIDI

${codeBlock('ts', `prepareSoundFont(
  source: ArrayBuffer | ArrayBufferView | string |
    { selectedPath: string; files: Map<string, Blob | Uint8Array> },
  options?: {
    maxBytes?: number // 256 MiB, at most 1 GiB
    root?: string // SFZ path only; defaults to the SFZ file's folder
  }
): Promise<SoundFontBank>

class SoundFontBank {
  static fromBytes(bytes: ArrayBuffer | ArrayBufferView): SoundFontBank
  toBytes(): Uint8Array
  readonly payload: ArrayBuffer
  readonly pages: readonly SoundFontPage[]
}

const midi: Readonly<{
  noteOn(channel: number, note: number, velocity: number): [number, number, number]
  noteOff(channel: number, note: number, velocity?: number): [number, number, number]
  controlChange(channel: number, controller: number, value: number): [number, number, number]
  pitchBend(channel: number, value14: number): [number, number, number] // 8192 is the centre
  programChange(channel: number, program: number): [number, number, number]
}>`)}

\`prepareSoundFont()\` turns SoundFont file bytes, a \`.sf2\` or \`.sfz\` path (Node.js), or an SFZ file set keyed by relative path into a bank for
[SoundFont Player](/dsp/effects/soundfont-player/). For an SFZ path, \`root\` is the
folder its sample paths may reach; set it to a shared parent folder when the SFZ refers
to samples such as \`../Samples/\`. \`toBytes()\` and \`fromBytes()\` save and reload a prepared bank without preparing it again. An \`assetResolver\` may
return a \`SoundFontBank\` or the bytes from \`toBytes()\`; see
[SoundFont banks](/dsp/concepts/assets-and-bundles/#soundfont-banks), which also covers
the Node.js limits. The \`midi\` helpers build \`MidiEvent\` messages; channels are
zero-based (0 to 15).

## ETA1 and catalog

${codeBlock('ts', `encodeEta1(options: {
  channels: readonly Float32Array[]
  sampleRate: number
  topology?: "unspecified" | "mono" | "independent" | "trueStereo" | "matrix"
  paths?: readonly MatrixPath[]
}): ArrayBuffer

getEffectCatalog(): Readonly<{
  version: 1
  channels: readonly EffectChannel[]
  effects: readonly EffectCatalogEntry[]
}>
const EFFECT_CATALOG: ReturnType<typeof getEffectCatalog>
createEffect<T extends EffectType>(
  type: T,
  ...options: T extends RequiredAssetEffectType
    ? [options: EffectOptionsByType[T]]
    : [options?: EffectOptionsByType[T]]
): EffectClassByType[T]`)}

\`encodeEta1()\` validates finite, equal-length planar channels and matrix paths.
\`EFFECT_CATALOG\`, \`EFFECT_CLASSES\`, and all ${catalog.effects.length} root class/factory pairs cover the
same semantic catalog as Python without private implementation data. Each
\`EffectCatalogEntry\` carries the effect \`type\`, its \`parameters\` (each an
\`EffectCatalogParameter\`), and the catalog metadata for seeds and assets.

## AudioWorklet

${codeBlock('ts', `EffeTuneNode.create(
  context: BaseAudioContext,
  input: string | ChainDocumentInput | BundleDocument |
    readonly (Effect | ChainEffectInput)[],
  options?: EffeTuneNodeOptions
): Promise<EffeTuneNode>

node.subscribe(callback: TelemetryCallback): () => void
node.unsubscribe(callback: TelemetryCallback): boolean
node.setParam(effectId: string, parameterName: string, value: unknown): Promise<void>
node.sendMidi(effectId: string, midi: MidiMessage): void
node.reset(): Promise<void>
node.close(): void
node.latencySamples: number
node.droppedTelemetryFrames: number`)}

Import \`EffeTuneNode\` from \`@effetune/dsp/worklet\`. The \`latencySamples\` getter
is refreshed by creation and awaited mutations; the wrapper does not accept scheduled
frame events. See
[Compatibility](/dsp/reference/compatibility/#analyzers-and-telemetry) for decoded
telemetry frame fields. Asset-configuration parameters listed under
[Streaming and events](/dsp/concepts/streaming-and-events/) cannot be changed on an
open node.

## Other exports and errors

\`parsePreset()\`, \`importLegacyPreset()\`, and \`isBundleDocument()\` handle semantic
documents. The public package entry points are derived from the package export map:

${npmExportTable(npmPackage)}

These synchronous Graph document builders never load the DSP artifact:

| Export | Result |
|---|---|
| \`normalizeGraphDocument()\` | Canonical Graph document from document input, with defaults materialized and nodes/edges sorted by ID |
| \`graphDocumentFromChain()\` | Serial Graph document built from a Chain document or effect list |
| \`chainDocumentFromGraph()\` | Chain document from an empty or serial identity-control Graph |
| \`createWetDryGraphDocument()\` | Same wet/dry document as \`Graph.wetDry()\` |
| \`createSendReturnGraphDocument()\` | Same send/return document as \`Graph.sendReturn()\` |

\`ValidationError\` covers audio/documents/options,
\`EffectError\` unknown effects, \`AssetError\` assets, \`EffeTuneRuntimeError\`
backend failures, and \`StateError\` invalid lifecycle operations.
`);

  const channelSelectors = stereoLayout => `## Channel selector

Every effect item has a \`channel\` selector. It defaults to \`"all"\`.

| Value | Processed channels |
|---|---|
| \`"all"\` | Every channel |
| \`"stereo"\` | Channels 1 and 2 (${stereoLayout}) |
| \`"left"\` / \`"right"\` | Channel 1 / channel 2 |
| \`"1"\` through \`"16"\` | That one channel |
| \`"34"\`, \`"56"\`, \`"78"\`, \`"910"\`, \`"1112"\`, \`"1314"\`, \`"1516"\` | That channel pair |

Processing fails with \`ValidationError\` when the selected channel or pair does not exist
in the audio. Channels the selector does not include pass through unprocessed, delayed by
the effect's latency so that all channels stay aligned. Bass Management requires
\`"all"\`, and Adaptive Prediction processes at most two channels, so it rejects \`"all"\`
for audio with more than two channels.`;

  add('chain-v1', `
The [raw schema](/dsp/schemas/chain-v1.schema.json) is authoritative. A document has
\`version: 1\` and ordered \`chain\` items. IDs are unique when present; semantic types,
parameters, channels, enabled state, and asset references reject unknown fields.
Some asset and cross-field rules require runtime validation after schema validation.

${channelSelectors('channel 1 in mono audio')}
`);

  add('graph-v1', `
Graph v1 is an experimental, opt-in processing model for explicit static audio DAGs.
It adds branching, deterministic additive merging, wet/dry and send/return routing,
edge controls, and automatic delay compensation without changing Chain v1. Choose a
Chain for an ordinary serial effect list; choose a Graph only when the routing itself is
part of the program.

The first version has one host main input and one host main output. Every effect node
still has one audio input and one audio output and uses the same semantic effect fields
as Chain v1. A graph is prepared before processing and remains structurally immutable
for the stream lifetime.

## Document

The [raw schema](/dsp/schemas/graph-v1.schema.json) is authoritative. This serial graph
uses flat Effect objects as nodes; there is no nested \`effect\` property:

${codeBlock('json', `{
  "version": 1,
  "input": { "id": "input" },
  "output": { "id": "output" },
  "nodes": [
    {
      "id": "level",
      "type": "Volume",
      "enabled": true,
      "channel": "all",
      "parameters": { "volume": -6 }
    }
  ],
  "edges": [
    { "id": "input-level", "source": "input", "destination": "level" },
    { "id": "level-output", "source": "level", "destination": "output" }
  ]
}`)}

The input, output, node, and edge IDs are stable nonempty strings. Endpoint and node IDs
share the reference namespace; edge IDs are also unique. Sources and destinations are
ID strings, not port objects. The input is source-only, the output is destination-only,
and every structural node and edge must lie on a path from input to output. Dangling
references, duplicate IDs, self-loops, cycles, and structurally disconnected elements
are rejected before processing.

Edge controls have these meanings:

| Field | Default | Contract |
|---|---:|---|
| \`gain\` | \`1\` | Finite linear amplitude from 0 through 4 |
| \`mute\` | \`false\` | A muted edge never contributes |
| \`pan\` | omitted, behaving as \`0\` | Optional linear stereo balance from -1 through 1; any explicit value is rejected outside a stereo stream |
| \`mixGroup\` | \`"default"\` | Selects the solo group at one destination |
| \`solo\` | \`false\` | If a group contains a solo edge, only its non-muted solo edges contribute |

Mute takes precedence over solo. An active edge applies gain, pan, fan-in compensation,
then summing. Edges entering one destination are summed by edge ID in UTF-8 byte order;
ready nodes use node ID in the same order. Document array order therefore does not
change audio. Canonical serialization materializes ordinary node and edge defaults and
sorts nodes and edges by ID. An omitted \`pan\` stays omitted so a caller's explicit pan
request remains distinguishable during stream-layout validation.

An empty graph is a unity, zero-latency identity. A disabled node is a zero-latency
identity bypass and does not create an effect instance. Mute and solo can make a branch
dormant without making the structural document invalid. An enabled node that still has
an active outgoing route to the output runs with zero-filled input even if all incoming
edges are suppressed, regardless of effect type. The presence of any such node prevents
the silence shortcut.

${channelSelectors('requires at least two channels')}

In a Graph, the unprocessed channels are part of each node's output. When parallel
branches merge, every branch delivers its own copy of those channels, and the merge sums
them like any other signal. For example, two branches that each lower only \`"left"\`
by 6 dB and merge at the output return the right channel at twice its input level.
Edge gain scales every channel, so it cannot remove only those copies. Use
\`channel: "all"\` for effects inside parallel branches, or place a channel-limited
effect on a serial route before the split or after the merge.

## APIs

JavaScript exposes the asynchronous \`createGraph()\`, \`Graph\`, and \`GraphStream\`
surface plus the synchronous document helpers \`normalizeGraphDocument()\`,
\`graphDocumentFromChain()\`, \`chainDocumentFromGraph()\`,
\`createWetDryGraphDocument()\`, and \`createSendReturnGraphDocument()\`. Python exposes
\`Graph\` and \`GraphStream\` with the same behavior and Python naming conventions, plus
the module-level \`wet_dry_graph_document()\` and \`send_return_graph_document()\`
builders.

A Graph can be loaded from a document, serialized, processed once with fresh state, or
opened as a stateful stream. It reports the prepared graph's common-max latency and
offers node, edge, adjacency, structural, and visualization queries. A GraphStream owns
the installed immutable plan and exposes processing, latency, the compile snapshot,
reset, safe parameter updates, and close. Both objects retain their own normalized copy;
mutating the caller's original document cannot alter an active plan.

\`Graph.fromChain()\` in JavaScript and \`Graph.from_chain()\` in Python create a serial
input-to-effects-to-output graph without changing the Chain or its parameters. They do
not replace Chain as the default API. A configuration that cannot meet Graph delay-
compensation rules fails with the same stable \`code\`, the same JSON \`path\`, and the
same offending node ID as the equivalent hand-written Graph document. The human-readable
message is not part of that guarantee, and the configuration is never silently rewritten.

Migration in the other direction is intentionally narrower. JavaScript \`toChain()\`
returns a Chain document, while Python \`to_chain()\` returns a new \`Chain\`. Conversion
is allowed only for an empty Graph or a single input-to-nodes-to-output serial path whose
every edge has identity controls: \`gain = 1\`, \`mute = false\`, \`solo = false\`,
\`mixGroup = "default"\`, and omitted or zero \`pan\`. Branching, merging, or any
non-identity edge control raises \`GRAPH_DOCUMENT_CONNECTIVITY\`; conversion never drops
routing behavior.

JavaScript conversion is asynchronous:

${codeBlock('js', `import { Graph, createChain, createVolume } from '@effetune/dsp';

const chain = await createChain([createVolume({ id: 'level', volume: -6 })]);
const graph = await Graph.fromChain(chain);
graph.close();
chain.close();`)}

Python conversion is synchronous and keeps Python naming conventions:

${codeBlock('python', `import effetune as et

chain = et.Chain([et.Volume(id="level", volume=-6)])
graph = et.Graph.from_chain(chain)
graph.close()`)}

### Supported surfaces

| Surface | Offline Graph | Stateful GraphStream | Status |
|---|---:|---:|---|
| JavaScript binding | Yes | Yes | Public Graph v1 API |
| Python binding | Yes | Yes | Public Graph v1 API |
| AudioWorklet / \`EffeTuneNode\` | No | No | Chain v1 only |
| CLI | No | No | Chain v1 documents only |
| Bundle documents | No | No | Bundles contain Chain v1 only |
| EffeTune app executor | No | No | The app pipeline does not execute Graph v1 |

Graph v1 has no scheduled parameter events. \`GraphStream.process()\` takes audio only;
JavaScript rejects a second options argument (including \`{ events: ... }\`) with
\`ValidationError\`, matching Python's audio-only method. Await each process call before
calling \`setParam()\` / \`set_param()\`; updates are supported only between process
calls, never concurrently with processing.

Only explicitly classified stream-safe parameters can change on an active GraphStream.
Parameters affecting latency, assets, channel selection, allocation, prepared state, or
delay-compensation eligibility require a new stream. This includes
\`FIRCrossover.bandCount\`, \`IRReverb.channelMode\`, and
\`IRReverb.convolutionRate\`. A positive-latency IRReverb is wet-only when
\`dryEnabled\` is false or \`dryLevel\` is \`-96 dB\`, the parameter minimum. A change
that makes its internal dry path active or inactive requires a new stream.

The current stream-safe allowlist is deliberately small:

- \`Volume.volume\`.
- \`IRReverb.dryLevel\` when latency is zero, when \`dryEnabled\` is false, or when both
  the current and new values are \`-96 dB\`.
- \`IRReverb.dryEnabled\` when latency is zero, when \`dryLevel\` is \`-96 dB\`, or when
  both the current and new values are false.

Every other parameter update raises \`ValidationError\` with
\`GRAPH_RECONFIGURATION_REQUIRED\`; create a new stream for that configuration.

## Recipes

Wet/dry and send/return are ordinary graph shapes, not separate runtime types.

JavaScript \`Graph.wetDry()\` / \`Graph.sendReturn()\` are exactly equivalent to
\`createWetDryGraphDocument()\` / \`createSendReturnGraphDocument()\`: the static methods
return the same canonical document as the function forms. Python \`Graph.wet_dry()\` /
\`Graph.send_return()\` construct a \`Graph\` from the same canonical document returned by
\`wet_dry_graph_document()\` / \`send_return_graph_document()\`. There is no hidden
difference between the corresponding forms.

- A wet/dry graph fans the input out to a dry edge and a wet effect node, then joins both
  at the output. Set the two output-edge gains for the desired mix.
- A send/return graph keeps the main route, adds an input-to-effect send edge, then mixes
  the effect's return edge at the destination. Additional sends use the same pattern.
- A positive-latency IRReverb must be wet-only internally: turn \`dryEnabled\` off or set
  \`dryLevel\` to \`-96 dB\`, the parameter minimum, and use an external dry edge. The
  compiler delays the shorter dry route to align it with the prepared wet route. An
  enabled internal dry path above the minimum is rejected rather than coerced.

| Recipe | Node ID | Edge IDs |
|---|---|---|
| Wet/dry | \`nodeId\`, else the effect's own ID, else \`wet\` | \`dry\`, \`wet-input\`, \`wet-output\` |
| Send/return | \`nodeId\`, else the effect's own ID, else \`return\` | \`main\`, \`send\`, \`return\` |
| \`fromChain()\` / \`from_chain()\` | Chain item IDs are kept | \`route-1\`, \`route-2\`, ... one per hop including the final hop to the output |

Endpoint IDs default to \`input\` and \`output\` for the wet/dry and send/return recipes;
\`fromChain()\` / \`from_chain()\` use \`main-input\` and \`main-output\`. For
\`fromChain()\` / \`from_chain()\`, a generated ID that collides with an existing node ID
gets a \`-2\`, \`-3\`, ... suffix.

This is the document produced by
\`Graph.wetDry(createVolume({ id: 'wet', volume: -6 }), { dry: 0.5, wet: 0.5 })\`:

${codeBlock('json', `{
  "version": 1,
  "input": { "id": "input" },
  "output": { "id": "output" },
  "nodes": [
    {
      "id": "wet",
      "type": "Volume",
      "enabled": true,
      "channel": "all",
      "parameters": { "volume": -6 }
    }
  ],
  "edges": [
    {
      "id": "dry",
      "source": "input",
      "destination": "output",
      "gain": 0.5,
      "mute": false,
      "mixGroup": "main",
      "solo": false
    },
    {
      "id": "wet-input",
      "source": "input",
      "destination": "wet",
      "gain": 1,
      "mute": false,
      "mixGroup": "default",
      "solo": false
    },
    {
      "id": "wet-output",
      "source": "wet",
      "destination": "output",
      "gain": 0.5,
      "mute": false,
      "mixGroup": "main",
      "solo": false
    }
  ]
}`)}

The two edges that reach the output share \`mixGroup "main"\`, so soloing either edge
selects between the wet and dry paths.

The document helpers only build canonical Graph documents. They add no hidden processing
semantics, buses, or special node types.

## Queries and snapshots

Document queries preserve the complete structural graph: normalized nodes and edges,
incoming and outgoing edge IDs, structural connectivity, and structural topological
order. The visualization snapshot contains the same structural elements and status data
but no coordinates or drawing dependency.

\`structuralSnapshot()\` / \`structural_snapshot()\` returns exactly four keys:
\`document\`, \`topologicalOrder\`, \`incoming\`, and \`outgoing\`.

The visualization snapshot's input and output endpoint entries contain only \`id\` and
\`kind\`; only effect nodes and edges carry a \`state\`.

The compile snapshot describes one prepared stream: effective, dormant, and disabled-
bypass elements; execution order; each node output's reusable buffer slot; processing
channel groups; node input/output and final-output latency; fan-in, pre-node, and final-
output compensation; common-max public latency; and capacity use. Treat snapshots as
read-only diagnostics. Graph v1 has no telemetry callback, subscription, or observation
API; analyzer telemetry remains available only on the documented Chain surfaces.

The word "effective" carries two different meanings, so read them separately. The
per-node snapshot flag \`effective\` means only that an active route still reaches the
node, so the plan gives it a schedule position and an output buffer slot. It is also
\`true\` for a disabled node on an active route; that node is additionally reported with
\`disabledBypass: true\` and still occupies a buffer slot even though its zero-latency
identity bypass creates no effect instance. The published capacity limit counts effect
instances instead, so only enabled nodes with \`effective: true\` consume it. A node no
active route reaches is \`dormant\` and not effective.

- \`version\` is always \`1\`, the compile snapshot format version.
- \`identity\` is true when the compiled document has no nodes and no edges, making the
  stream a bit-exact, zero-latency pass-through.
- \`silence\` is true when the graph is not \`identity\`, no active route carries main
  input to the output, and no enabled node has an active outgoing route to the output,
  so the output is all zeros.

\`scheduleIndex\` and \`bufferSlot\` are \`null\` in JavaScript and \`None\` in Python
whenever the node holds no such slot: every dormant node has neither, and a \`silence\`
plan allocates no buffers, so every node reports a null \`bufferSlot\`.

Delay compensation uses latency reported by each effective instance after assets are
active. It aligns every fan-in per channel, aligns each multi-channel processing group
before its kernel, then aligns all output channels to one common maximum. Preparation
also allocates all live buffers and delay state. Processing performs no graph validation,
allocation, asset activation, lock, I/O, or WebAssembly memory growth.

## Capacity

Graph v1 publishes the implementation limits used by every binding. A document may
contain at most ${graphContract.capacity.maxStructuralNodes} structural nodes and
${graphContract.capacity.maxEdges} edges. Preparation may create at most
${graphContract.capacity.maxEffectiveInstances} effect instances, assign at
most ${graphContract.capacity.maxLiveBuffers} live buffers, and reserve at most
${graphContract.capacity.maxWorkspaceBytes.toLocaleString('en-US')} bytes of workspace.
Delay lines for fan-in, pre-node processing groups, and the main output share that
workspace limit; there is no separate public delay-line quota.

## Errors

Document failures use stable \`GRAPH_DOCUMENT_*\` codes and a JSON path.

| Code | Meaning |
|---|---|
| \`GRAPH_DOCUMENT_ID\` | A missing, empty, duplicated, or otherwise invalid input, output, node, or edge ID |
| \`GRAPH_DOCUMENT_REFERENCE\` | An edge names an undeclared endpoint or node, the source-only input or destination-only output rule is broken, a node is not a valid effect document, a node names an unknown effect type at \`/nodes/<i>/type\`, or a node's \`assets\` are invalid at \`/nodes/<i>/assets\` |
| \`GRAPH_DOCUMENT_CYCLE\` | A self-loop or a longer cycle makes the document non-acyclic |
| \`GRAPH_DOCUMENT_CONNECTIVITY\` | A node or edge is off every input-to-output path, or a conversion target is not an empty or serial identity-control graph |
| \`GRAPH_DOCUMENT_CHANNEL\` | A node \`channel\` selector is invalid, or an explicit edge \`pan\` was supplied for a non-stereo stream layout |
| \`GRAPH_DOCUMENT_EDGE_CONTROL\` | An edge \`gain\`, \`pan\`, \`mute\`, \`solo\`, or \`mixGroup\` value is out of range or invalid for the layout |
| \`GRAPH_DOCUMENT_PARAMETER\` | A node parameter failed catalog validation; \`path\` is \`/nodes/<i>/parameters/<name>\`. A rejected \`setParam()\` / \`set_param()\` value reports the same code and path |

Preparation can additionally report:

| Code | Meaning |
|---|---|
| \`GRAPH_CAPACITY\` | A published structural-node, effective-instance, edge, live-buffer, or workspace capacity was exceeded |
| \`GRAPH_INSTANCE_PREPARE\` | An effective effect or required asset could not become ready before installation |
| \`GRAPH_LATENCY_OVERFLOW\` | A cumulative latency cannot be represented safely |
| \`GRAPH_UNSUPPORTED_CAPABILITY\` | The prepared configuration cannot satisfy Graph v1 processing or latency rules |
| \`GRAPH_PLAN_MEMORY\` | The complete immutable plan could not be allocated |

Error type does not follow the stage. Every \`GRAPH_DOCUMENT_*\` code and a
\`GRAPH_UNSUPPORTED_CAPABILITY\` raised for the document arrive as \`ValidationError\`
because each one is a caller-fixable document mistake; an unknown effect type arrives as
\`EffectError\` with the \`GRAPH_DOCUMENT_REFERENCE\` code, and a node whose \`assets\`
are missing, unknown, empty, or supplied to an effect that takes none arrives as
\`AssetError\` with that same code and \`/nodes/<i>/assets\`. A JavaScript DSP artifact
built without Graph v1 support is the one \`GRAPH_UNSUPPORTED_CAPABILITY\` that stays a
runtime error, because no document change fixes it. The remaining preparation codes
(\`GRAPH_CAPACITY\`, \`GRAPH_INSTANCE_PREPARE\`, \`GRAPH_LATENCY_OVERFLOW\`, and
\`GRAPH_PLAN_MEMORY\`) arrive as the runtime error type, except that an asset the
resolver cannot supply or prepare keeps \`AssetError\` with \`GRAPH_INSTANCE_PREPARE\`
and \`/nodes/<i>/assets\`. The class therefore follows the cause, not the stage: branch
on \`code\` rather than on the class when both stages must be handled together.

A rejected \`setParam()\` / \`set_param()\` reports one of three codes: a node ID absent
from the document gives \`GRAPH_DOCUMENT_REFERENCE\` with an empty \`path\`, a node the
prepared plan does not run gives \`GRAPH_RECONFIGURATION_REQUIRED\` with \`/nodes/<i>\`,
and a value the catalog rejects gives \`GRAPH_DOCUMENT_PARAMETER\`.

Errors include the graph path and, when applicable, the offending node or edge ID.
JavaScript uses camelCase \`nodeId\` and \`edgeId\`; Python uses \`node_id\` and
\`edge_id\`. Failed preparation installs nothing and returns no partial stream.

Document normalization and validation happen when the Graph is created or loaded. A
string passed to \`Graph.load()\` is JSON document text, not a path or URL. JavaScript
also loads the selected DSP artifact while creating a nonempty Graph. Native effect and
asset preparation, layout checks, latency analysis, and graph compilation happen when
\`stream()\` is called; offline \`process()\` reaches the same phase because it opens a
temporary stream. Code that recovers from Graph errors must therefore cover both Graph
creation and stream preparation.

Catch the public base error and branch on stable \`code\` and \`path\` fields. Do not
parse the human-readable message:

${codeBlock('js', `import { EffeTuneError, createGraph } from '@effetune/dsp';

export async function processGraph(document, audio) {
  let graph;
  let stream;
  try {
    graph = await createGraph(document);
    stream = await graph.stream({ sampleRate: 48000, channels: audio.length });
    return await stream.process(audio);
  } catch (error) {
    if (!(error instanceof EffeTuneError)) throw error;
    console.error(error.code ?? error.name, error.path ?? '', error.message);
    return null;
  } finally {
    stream?.close();
    graph?.close();
  }
}`)}

${codeBlock('python', `import effetune as et

def process_graph(document, audio):
    graph = None
    stream = None
    try:
        graph = et.Graph(document)
        stream = graph.stream(48_000, channels=audio.shape[0])
        return stream.process(audio)
    except et.EffeTuneError as error:
        print(error.code or type(error).__name__, error.path or "", str(error))
        return None
    finally:
        if stream is not None:
            stream.close()
        if graph is not None:
            graph.close()`)}

## Limitations

Graph v1 does not provide sidechains, key inputs, multiple node ports, multiple host I/O
buses, feedback or cycles, nested runtime graphs, physical thread parallelism, structural
editing during a stream, state-preserving plan replacement, or clickless graph switching.
It does not replace the EffeTune application's existing pipeline executor. These are
deliberate first-version boundaries, not alternate schema fields.
`);

  add('bundle-v1', `
The [raw schema](/dsp/schemas/bundle-v1.schema.json) is authoritative. A Bundle contains
Chain v1 plus external asset manifests with ID, reference, SHA-256, byte length, and
ETA1 format. Python \`Bundle.pack()\` and \`effetune bundle pack\` write this directory
layout; JavaScript \`encodeEta1()\` writes canonical ETA1 bytes for resolvers. The
resolver verifies hash, size, rate, channel, topology, and cross-field rules before
processing. ZIP containers are outside v1.
`);

  add('compatibility', `
${pythonPlatforms}

Node.js \`>=18\` is required. Chromium
is acceptance-tested. Other evergreen browsers are designed for but unverified.
AudioWorklet support requires HTTPS or localhost; direct \`file:\` loading is unsupported.
The npm package is ESM-only; use \`.mjs\` or a consumer package with
\`"type": "module"\`. CommonJS \`require()\` is unsupported.

Graph v1 is supported on the JavaScript and Python bindings only; see
[Graph v1 supported surfaces](/dsp/reference/graph-v1/#supported-surfaces).

The core does not decode, encode, resample, call ffmpeg, or host VST/AU. Loudness and
true-peak readings are available through \`AnalogMeter\` telemetry.

## Analyzers and telemetry

\`AnalogMeter\`, \`ChromaSpiral\`, \`LevelMeter\`, \`NoteSpectrogram\`, \`Oscilloscope\`, \`PitchMeter\`,
\`RhythmAnalyzer\`, \`SpectrumAnalyzer\`, \`Spectrogram\`, \`StereoMeter\`, \`TonalBalanceEQ\`, and
\`TuningMeter\` expose decoded semantic observations in Python, JavaScript offline and
streaming processing, and AudioWorklet. Telemetry is opt-in: the first callback or
subscriber enables it and the last unsubscribe disables it. Long renders drain after
every processing block. Public frames identify the semantic effect and contain owned
arrays; binary frame types, versions, tap IDs, payload bytes, and Worklet transport stay
private. Unknown or malformed frames are discarded.

The \`telemetry\` list in a catalog entry names the effect's internal observation
streams; it is metadata, not a list of \`frame.kind\` values. Streams of the types above
are decoded as follows, and every other catalog telemetry name, such as
\`gainReduction\` or \`vinylStatus\`, is metadata only and delivers no frames:

| Catalog telemetry | \`frame.kind\` |
|---|---|
| \`analogMeter\` | \`analogMeter\` |
| \`levelMeter\` | \`level\` |
| \`noteSpectrogram\`, \`noteTimbre\`, \`noteChordKey\` | Same name |
| \`oscilloscope\` | \`oscilloscope\` |
| \`pitch\` | \`pitch\` |
| \`rhythmAnalyzer\` | \`rhythmAnalyzer\` |
| \`spectrum\`, \`spectrumHq\` | Same name |
| \`spectrogram\`, \`spectrogramHq\` | Same name |
| \`stereoMeter\` | \`stereo\` |
| \`tonalBalance\` | \`tonalBalance\` |

Common metadata:

| JavaScript / Python | Meaning |
|---|---|
| \`kind\` / \`kind\` | \`analogMeter\`, \`level\`, \`noteSpectrogram\`, \`noteTimbre\`, \`noteChordKey\`, \`oscilloscope\`, \`pitch\`, \`rhythmAnalyzer\`, \`spectrum\`, \`spectrumHq\`, \`spectrogram\`, \`spectrogramHq\`, \`stereo\`, or \`tonalBalance\` |
| \`effectType\` / \`effect_type\` | Semantic effect type |
| \`effectId\` / \`effect_id\` | Declared effect ID, or null / \`None\` |
| \`effectIndex\` / \`effect_index\` | Zero-based position in the declared DSP chain |
| \`sequence\` / \`sequence\` | Per-tap telemetry sequence number |
| \`dropped\` / \`dropped\` | Frames lost since the previous decoded delivery |

Analyzer fields:

| Kind | JavaScript / Python | Unit and shape / order |
|---|---|---|
| Analog Meter | \`mode\` / \`mode\` | Mode index: 0 VU, 1 PPM, 2 RMS, 3 Sample Peak, 4 True Peak, 5 Loudness, 6 Custom |
| Analog Meter | \`channelCount\` / \`channel_count\` | Number of channel records, 1 to 16 |
| Analog Meter | \`channels\` / \`channels\` | Processing-channel order; each item has \`needleDb\` / \`needle_db\` and \`maxDb\` / \`max_db\`. Outside Loudness mode these are the ballistic needle reading in dB and the highest needle reading since the previous frame; VU, RMS, and every Custom detector are scaled so a sine wave reads its peak level. In Loudness mode they are that channel's momentary and short-term LUFS (unweighted, ungated reference values) |
| Analog Meter | \`integratedValid\`, \`lraValid\` / \`integrated_valid\`, \`lra_valid\` | True once integrated loudness or loudness range has enough gated data; always false outside Loudness mode |
| Analog Meter | \`program\` / \`program\` | Loudness mode only, otherwise null / \`None\`: \`momentary\`, \`shortTerm\` / \`short_term\`, and \`integrated\` in LUFS (BS.1770 / EBU R128), \`lra\` in LU (EBU Tech 3342), \`maxTruePeak\` / \`max_true_peak\` in dBTP, and \`integratedSeconds\` / \`integrated_seconds\`; \`integrated\` and \`lra\` are 0 until their valid flag is true |
| Analog Meter | All dB and LUFS values | Floored at -240; true peak above 0 dBTP is reported as measured |
| Level | \`channels\` / \`channels\` | Processing-channel order; each item has linear-amplitude \`peak\`, linear-amplitude \`rms\`, and boolean \`clipped\` (a sample exceeded full scale) |
| Oscilloscope | \`sampleRate\` / \`sample_rate\` | Hz |
| Oscilloscope | \`captureSampleCount\` / \`capture_sample_count\` | Samples in the full capture |
| Oscilloscope | \`triggerOffset\` / \`trigger_offset\` | Trigger position in samples from capture start |
| Oscilloscope | \`triggered\` / \`triggered\` | True for a real trigger; false for an automatic sweep |
| Oscilloscope | \`encoding\` / \`encoding\` | \`samples\` for raw points, \`minMax\` for ordered reduced points, or \`envelope\` for minimum/maximum bands |
| Oscilloscope | \`sampleIndices\` / \`sample_indices\` | \`[point]\` capture indices, paired with \`values\`; empty for \`envelope\` |
| Oscilloscope | \`values\` / \`values\` | \`[point]\` linear-amplitude values; empty for \`envelope\` |
| Oscilloscope | \`extrema\` / \`extrema\` | \`envelope\` only: interleaved minimum/maximum amplitude pairs, oldest first |
| Oscilloscope | \`bucketCount\` / \`bucket_count\` | Number of envelope intervals, including the overlap preceding a rolling window |
| Oscilloscope | \`bucketSamples\` / \`bucket_samples\` | Samples per rolling interval; zero for triggered captures, whose boundaries are floor(i × captureSampleCount / bucketCount) |
| Oscilloscope | \`endSample\` / \`end_sample\` | Exclusive sample counter at the right edge of a rolling snapshot; zero for triggered captures |
| Oscilloscope | \`rolling\` / \`rolling\` | True for Trigger Mode Off envelopes. The first interval starts at (floor((endSample − 1) / bucketSamples) − bucketCount + 1) × bucketSamples; clip to the displayed window |
| Spectrum | \`sampleRate\` / \`sample_rate\` | Hz |
| Spectrum | \`points\` / \`points\` | FFT size exponent; FFT size is \`2 ** points\` |
| Spectrum | \`binsTruncated\` / \`bins_truncated\` | True when the highest bins were omitted to fit transport capacity |
| Spectrum | \`currentDb\` / \`current_db\` | dBFS \`[bin]\`, ascending frequency from DC |
| Spectrum | \`peakDb\` / \`peak_db\` | Peak-held dBFS \`[bin]\`, same order and length as current |
| Spectrum HQ / Spectrogram HQ | \`sampleRate\` / \`sample_rate\` | Hz |
| Spectrum HQ / Spectrogram HQ | \`points\` / \`points\` | FFT size exponent; the short FFT size is \`2 ** points\` |
| Spectrum HQ / Spectrogram HQ | \`hop\` / \`hop\` | Nominal analysis step in input samples |
| Spectrum HQ / Spectrogram HQ | \`generation\`, \`frameIndex\` / \`generation\`, \`frame_index\` | Non-zero analysis generation and unsigned observation counter within it |
| Spectrum HQ / Spectrogram HQ | \`captureEnd\` / \`capture_end\` | End sample index of the aligned analysis capture; JavaScript uses \`bigint\` |
| Spectrum HQ / Spectrogram HQ | \`cellCount\`, \`minFrequency\`, \`maxFrequency\` / \`cell_count\`, \`min_frequency\`, \`max_frequency\` | Log-frequency grid count and bounds in Hz |
| Spectrum HQ / Spectrogram HQ | \`firstValidIndex\`, \`validCellCount\` / \`first_valid_index\`, \`valid_cell_count\` | Contiguous valid part of the grid; cells outside it have no input-band data |
| Spectrum HQ | \`currentDb\` / \`current_db\` | dBFS \`[cell]\`, in ascending log-frequency grid order |
| Spectrum HQ | \`peakDb\` / \`peak_db\` | Peak-held dBFS \`[cell]\`, same order and length as current |
| Note Spectrogram | \`sampleRate\` / \`sample_rate\` | Hz |
| Note Spectrogram | \`timeSeconds\` / \`time_seconds\` | Observation time in seconds on the processing timeline |
| Note Spectrogram | \`firstMidi\` / \`first_midi\` | \`21\`, the first piano-key MIDI note before fine-pitch offsets are applied |
| Note Spectrogram | \`hopSeconds\` / \`hop_seconds\` | Nominal time step between analysis observations, in seconds |
| Note Spectrogram | \`frameIndex\` / \`frame_index\` | Unsigned observation counter within the current analysis generation |
| Note Spectrogram | \`divisionsPerSemitone\` / \`divisions_per_semitone\` | \`5\`; each semitone has bins at -40, -20, 0, +20, and +40 cents around its center |
| Note Spectrogram | \`generation\` / \`generation\` | Non-zero analysis generation; a change indicates that analyzer state restarted |
| Note Spectrogram | \`revisionAge\` / \`revision_age\` | 0 when there is no final revision, or 8 when final revised confidences refer to the frame eight observations earlier in the same generation; subtract this age from \`frameIndex\` modulo 2^32 to identify that frame |
| Note Spectrogram | \`levels\` / \`levels\` | Pitch confidence in [0, 1] as JavaScript \`Float32Array[440]\` or Python \`tuple[440]\`; index \`i\` maps to MIDI \`firstMidi + (i - 2) / divisionsPerSemitone\` |
| Note Spectrogram | \`revisedLevels\` / \`revised_levels\` | Revised pitch confidence in [0, 1], with the same shape and pitch indexing as \`levels\`; null / \`None\` when \`revisionAge\` is 0 |
| Note Spectrogram | \`revisions\` / \`revisions\` | Available updates in order of age 2, 4, and 8 observations (40, 80, and 160 ms); each item has \`age\` and \`levels\` with the same pitch indexing as current levels. Subtract each age from \`frameIndex\` modulo 2^32 to identify its frame; the list is empty before the first update is available |
| Note Spectrogram | \`volumeDb\` / \`volume_db\` | Volume in dB as JavaScript \`Float32Array[440]\` or Python \`tuple[440]\`, with the same pitch indexing as \`levels\`; values include a 3 dB/octave correction above 100 Hz, and -240 dB means no level was measured |
| Note Spectrogram | \`pitchCents\` / \`pitch_cents\` | Current-frame estimated cent offsets as JavaScript \`Float32Array[88]\` or Python \`tuple[88]\`, without rounding to the confidence grid; index \`n\` maps to MIDI \`firstMidi + n + pitchCents[n] / 100\`. Confidence revisions do not change these offsets |
| Note Chord Key | \`sampleRate\`, \`timeSeconds\`, \`hopSeconds\` / \`sample_rate\`, \`time_seconds\`, \`hop_seconds\` | Hz, current observation time, and nominal analysis step in seconds; emitted when \`chordKeyEnabled\` is true |
| Note Chord Key | \`generation\`, \`frameIndex\` / \`generation\`, \`frame_index\` | Non-zero analysis generation and unsigned current observation counter |
| Note Chord Key | \`immediateRoot\`, \`immediateQuality\`, \`immediateBass\` / \`immediate_root\`, \`immediate_quality\`, \`immediate_bass\` | Chord for the observation two steps earlier: root and bass pitch classes C..B (0..11); quality 0..10 in major, minor, diminished, augmented, major seventh, minor seventh, dominant seventh, diminished seventh, half-diminished seventh, sus2, sus4 order. All three are null / \`None\` for no chord |
| Note Chord Key | \`confirmedRoot\`, \`confirmedQuality\`, \`confirmedBass\` / \`confirmed_root\`, \`confirmed_quality\`, \`confirmed_bass\` | Confirmed chord for the observation eleven steps earlier, with the same encoding as the immediate chord |
| Note Chord Key | \`confirmedProbability\` / \`confirmed_probability\` | Model probability in [0, 1] assigned to the delayed selected chord/bass pair, including no chord; zero before a result is available. This is not a calibrated probability of real-world correctness |
| Note Chord Key | \`localKey\`, \`overallKey\` / \`local_key\`, \`overall_key\` | Keys: C..B major (0..11), C..B minor (12..23). Local key describes the observation fifteen steps earlier; 24 means no key, and null / \`None\` means it is not yet available. Overall key counts tonal observations since analysis began or the latest stream boundary; null / \`None\` until enough observations are available, then retained through observations with no key |
| Note Timbre | \`sampleRate\` / \`sample_rate\` | Hz; emitted by Note Spectrogram when \`timbreEnabled\` is true (default false) |
| Note Timbre | \`timeSeconds\`, \`hopSeconds\` / \`time_seconds\`, \`hop_seconds\` | Current analysis observation time and nominal analysis step, in seconds on the processing timeline |
| Note Timbre | \`generation\`, \`frameIndex\` / \`generation\`, \`frame_index\` | Non-zero analysis generation and unsigned current observation counter; a generation change starts a new analysis history |
| Note Timbre | \`noteId\` / \`note_id\` | Non-zero note identity within the generation; distinguishes repeated starts at the same pitch |
| Note Timbre | \`midi\` / \`midi\` | Integer piano-key MIDI note, 21 to 108 |
| Note Timbre | \`event\` / \`event\` | \`start\`, \`result\`, or \`end\`; a result updates the identified note after its observations are available |
| Note Timbre | \`startFrameIndex\` / \`start_frame_index\` | Analysis observation counter at the note's detected start |
| Note Timbre | \`endFrameIndex\` / \`end_frame_index\` | Analysis observation counter at the detected end, or null / \`None\` while the end is not known |
| Note Timbre | \`probabilities\` / \`probabilities\` | \`result\` only: probabilities in [0, 1] as JavaScript \`Float32Array[9]\` or Python \`tuple[9]\`, ordered Bass, Guitar, Piano, Strings, Wind, Synth, Organ, Other, Vocal; null / \`None\` for start and end |
| Pitch | \`sampleRate\` / \`sample_rate\` | Hz |
| Pitch | \`timeSeconds\` / \`time_seconds\` | Observation time in seconds on the processing timeline |
| Pitch | \`hopSeconds\` / \`hop_seconds\` | Nominal time step between analysis observations, in seconds |
| Pitch | \`frameIndex\` / \`frame_index\` | Unsigned observation counter within the current analysis generation |
| Pitch | \`generation\` / \`generation\` | Non-zero analysis generation; a change indicates that analyzer state restarted |
| Pitch | \`f0Hz\` / \`f0_hz\` | Detected fundamental frequency in Hz; 0 when unvoiced |
| Pitch | \`midi\` / \`midi\` | Fractional MIDI note relative to the configured A4 reference; 0 when unvoiced |
| Pitch | \`cents\` / \`cents\` | Difference from the nearest semitone in cents, from -50 to +50; 0 when unvoiced |
| Pitch | \`confidence\` / \`confidence\` | Detection confidence in [0, 1]; 0 when unvoiced |
| Pitch | \`levelDb\` / \`level_db\` | Analyzed input level in dB |
| Pitch | \`voiced\` / \`voiced\` | True when the pitch fields contain a detected fundamental pitch |
| Rhythm Analyzer | \`sampleRate\` / \`sample_rate\` | Analysis rate in Hz: 48000 for 8, 11.025, 16, 22.05, 24, 32, 44.1, and 48 kHz input, 96000 for 88.2 and 96 kHz, and 192000 for 176.4, 192, 352.8, and 384 kHz; at any other input rate, reports the input rate with no onset or beat analysis |
| Rhythm Analyzer | \`generation\` / \`generation\` | Non-zero analysis generation; a change indicates that tracker state restarted |
| Rhythm Analyzer | \`envelopeHopSamples\`, \`envelopeFrameCount\` / \`envelope_hop_samples\`, \`envelope_frame_count\` | Onset-envelope step in samples at \`sampleRate\` (512 at 48000 Hz), and envelope frames analyzed since the generation started |
| Rhythm Analyzer | \`timeSeconds\`, \`latencySeconds\` / \`time_seconds\`, \`latency_seconds\` | Observation time and analysis latency in seconds on the processing timeline; the latency includes the resampler delay when the input rate differs from \`sampleRate\` |
| Rhythm Analyzer | \`droppedEvents\` / \`dropped_events\` | Onset or beat events discarded before delivery |
| Rhythm Analyzer | \`locked\`, \`lockEpoch\` / \`locked\`, \`lock_epoch\` | \`locked\` is the shown-beat gate: true when short-term evidence is positive, retained while long-term evidence exceeds 0.02, and false on digital silence. It is independent of the stored grid and preview. \`lockEpoch\` identifies the stored analysis grid |
| Rhythm Analyzer | \`confidence\` / \`confidence\` | Evidence-derived confidence in [0, 1], independent of whether the shown-beat gate is open; 0 on digital silence |
| Rhythm Analyzer | \`periodSeconds\` / \`period_seconds\` | Beat period of the stored committed grid; may remain positive while \`locked\` is false. 0 when no committed grid is available or on digital silence |
| Rhythm Analyzer | \`nextBeatFrame\`, \`nextBeatFraction\`, \`nextBeatIndex\` / \`next_beat_frame\`, \`next_beat_fraction\`, \`next_beat_index\` | Stored committed-grid anchor as an envelope frame, its fractional part in [0, 1), and its beat index; these fields do not predict the next shown beat |
| Rhythm Analyzer | \`combBestBpm\` / \`comb_best_bpm\` | Strongest tempo candidate in BPM, locked or searching |
| Rhythm Analyzer | \`tempogram\` / \`tempogram\` | JavaScript \`Float32Array[192]\` or Python \`tuple[192]\` normalized bins, 48 per octave from 30 to 480 BPM |
| Rhythm Analyzer | \`events\` / \`events\` | Delivered onset and beat events; each has \`frame\`, \`fraction\`, \`lockEpoch\` / \`lock_epoch\`, \`beatIndex\` / \`beat_index\`, \`beatFraction\` / \`beat_fraction\`, \`periodSeconds\` / \`period_seconds\`, \`strength\`, \`band\`, \`flags\`, and \`unlocked\`. Flags: 0 committed onset, 1 unlocated onset, 2 shown forward beat, 3 provisional onset, 4 hidden forward beat, 5 committed beat. \`unlocked\` is true only for flag 1; provisional onsets may arrive again with committed coordinates at the same timestamp. For onsets, \`band\` is 0 low, 1 mid, or 2 high and \`strength\` is the hit probability in (0, 1]; beat events use band 0, beat fraction 0, and confidence in [0, 1]. Flag 5 uses a signed frame; other event frames are unsigned |
| Rhythm Analyzer | \`previewPeriodSeconds\`, \`previewBeats\` / \`preview_period_seconds\`, \`preview_beats\` | Replaceable current best path, independent of the shown-beat gate and available before a committed grid. The period is in seconds (0 when unavailable); up to 12 beats each contain signed \`frame\`, \`fraction\` in [0, 1), and signed \`beatIndex\` / \`beat_index\`. Replace the previous preview on every frame; its beat coordinates remain revisable |
| Rhythm Analyzer | \`displayMode\`, \`drumLatencySeconds\` / \`display_mode\`, \`drum_latency_seconds\` | Display selection (\`band\` or \`drums\`) and actual drum analysis latency in seconds, including model/peak lookahead, resampling and per-instance scheduling; transport and drawing time are separate |
| Rhythm Analyzer | \`drumEvents\` / \`drum_events\` | Accepted drum hits with \`frame\`, \`fraction\`, \`audioTimeSeconds\` / \`audio_time_seconds\`, \`lockEpoch\` / \`lock_epoch\`, \`beatIndex\` / \`beat_index\`, \`beatFraction\` / \`beat_fraction\`, \`periodSeconds\` / \`period_seconds\`, raw \`logit\`, \`lane\`, \`flags\` and \`unlocked\`. Lanes 0–4 are Kick, Snare, Hi-hat, Cymbals and Tom. The Rhythm Analyzer display uses lanes 0–3; Visualizer Drums uses all five lanes. Audio time is (frame + fraction) × 256 / 24000 seconds and remains fixed when beat annotations change. Annotation flags are 0 committed, 1 unavailable, 3 provisional. A hit remains valid without a beat estimate; display strength is sigmoid(logit), independently of beat confidence |
| Spectrogram | \`sampleRate\` / \`sample_rate\` | Hz |
| Spectrogram | \`timeSeconds\` / \`time_seconds\` | Observation time in seconds on the processing timeline |
| Spectrogram | \`points\` / \`points\` | FFT size exponent; FFT size is \`2 ** points\` |
| Spectrogram | \`intensities\` / \`intensities\` | \`uint8[256]\` display intensity, high-to-low log-frequency cells from index 0 through 255 |
| Spectrogram HQ | \`intensities\` / \`intensities\` | \`uint8[256]\` display intensity, high-to-low log-frequency grid cells from index 0 through 255 |
| Stereo | \`sampleRate\` / \`sample_rate\` | Hz |
| Stereo | \`discontinuity\` / \`discontinuity\` | True when the sample delta is incomplete after truncation or a window change |
| Stereo | \`samples\` / \`samples\` | JavaScript \`Float32Array[side0, mid0, ...]\`; Python \`tuple[(side, mid), ...]\`; linear amplitude where side is R-L and mid is L+R |
| Stereo | \`envelope\` / \`envelope\` | Linear-amplitude \`[360]\` polar-angle bins in index order |
| Stereo | \`correlation\` / \`correlation\` | Unitless stereo correlation in [-1, 1] |
| Stereo | \`balance\` / \`balance\` | Right-versus-left energy balance in dB |
| Stereo | \`peakLeft\` / \`peak_left\` | Left linear-amplitude peak |
| Stereo | \`peakRight\` / \`peak_right\` | Right linear-amplitude peak |
| Tonal Balance EQ | \`sampleRate\` / \`sample_rate\` | Hz |
| Tonal Balance EQ | \`targetIndex\` / \`target_index\` | Index of the active \`target\` choice |
| Tonal Balance EQ | \`absoluteGate\`, \`relativeGate\` / \`absolute_gate\`, \`relative_gate\` | True when the last 400 ms block reached -70 LKFS, and when it also passed the relative gate; only gated-in audio updates the statistics |
| Tonal Balance EQ | \`loudnessValid\`, \`loudnessLkfs\` / \`loudness_valid\`, \`loudness_lkfs\` | Integrated gated loudness since reset in LKFS; 0 until valid |
| Tonal Balance EQ | \`targetValid\` / \`target_valid\` | True when the active target has data for at least one band |
| Tonal Balance EQ | \`makeupDb\` / \`makeup_db\` | Applied make-up gain in dB |
| Tonal Balance EQ | \`gatedHopCount\` / \`gated_hop_count\` | Gated-in analysis steps integrated since reset |
| Tonal Balance EQ | \`levelDb\`, \`persistence\`, \`presence\` / \`level_db\`, \`persistence\`, \`presence\` | Per band: measured level in dB on the \`averageSpl\` scale; \`persistence\`, the share of analysis time the band was above the hearing threshold, in [0, 1]; and \`presence\`, \`persistence\` times the share judged to be music content rather than steady noise or noise floor, in [0, 1]; 41 ERB-rate bands at \`(10 ** ((b + 1) / 21.4) - 1) * 1000 / 4.37\` Hz, 26 Hz to 18.6 kHz, as JavaScript \`Float32Array[41]\` or Python \`tuple[41]\` |
| Tonal Balance EQ | \`commandDb\` / \`command_db\` | Per-band correction in dB before the cut-only shift |
| Tonal Balance EQ | \`targetMuDb\`, \`targetSigmaDb\` / \`target_mu_db\`, \`target_sigma_db\` | Active target relative level and its spread per band in dB; 0 where the target has no data |
| Tonal Balance EQ | \`bandFlags\` / \`band_flags\` | \`uint8[41]\`: bit 0 stationary, bit 1 noise floor, bit 2 has target, bit 3 has level, bit 4 inside \`low\`-\`high\` |
| Tonal Balance EQ | \`responseDb\` / \`response_db\` | Applied response including make-up gain in dB at 128 points \`20 * 1000 ** (i / 127)\` Hz |

Note Timbre is separate from the pitch-confidence frames and does not delay them or
change the pass-through audio latency of 0 samples. To place a note's start on the
processing timeline, subtract \`((frameIndex - startFrameIndex) >>> 0) * hopSeconds\`
from \`timeSeconds\` in JavaScript; use the difference modulo 2^32 in Python.
A result's \`timeSeconds\` identifies the analysis observation when its estimate
became available, rather than its note's start. The three-group probabilities are
Vocal = probabilities[8], Bass = probabilities[0], and Other = sum(probabilities[1:8]);
the three-group and nine-group color views mix their group RGB colors in proportion
to the respective probabilities. These are estimates,
not guaranteed instrument identities; drums are outside the classification groups.
Instrument estimation uses earlier notes in the music as clues, so estimates are
less reliable immediately after enabling it or seeking. Completed instrument
estimates are not revised.

\`frame.dropped\` reports loss since the previous decoded delivery. By contrast,
\`dropped_telemetry_frames\` on a Python stream and \`droppedTelemetryFrames\` on a
JavaScript stream or node are cumulative for that object's lifetime.

Telemetry stays local: the library only passes decoded frames to in-process Python
callbacks or callbacks in the browser page. It does not automatically collect, persist,
or send telemetry over the network, and it does not collect device or user identifiers.

Other catalog telemetry remains metadata-only. Dynamics gain-reduction observations
are not part of this API.
`);

  add('verification', `
Each test case processes a fixed input and compares the output with a frozen
reference output under that case's tolerance. The same cases run on the native
Python package, the JavaScript package's baseline and SIMD WebAssembly modules, and
the AudioWorklet in Chromium. These comparisons check processing behavior; they do
not promise byte-identical output across backends. See [Determinism](/dsp/concepts/determinism/)
for the conditions needed to reproduce a result.

Package checks also exercise installation and the documented examples. See the
[DSP Library Release workflow results](https://github.com/Frieve-A/effetune/actions/workflows/dsp-library-release.yml)
for the verification status of published releases and [Release integrity](/dsp/reference/release-integrity/)
for published package checksums and provenance.

Use [Compatibility](/dsp/reference/compatibility/) to check supported runtimes
and browser requirements before integrating the library.
`);

  add('release-integrity', `
EffeTune is MIT licensed. Python wheels include PFFFT and nanobind notices; the npm
tarball includes the PFFFT notice. Release automation builds and clean-installs
candidates, checks goldens, emits checksums, an SPDX SBOM, and provenance attestations.

The registries hold the authoritative published versions. \`pip install effetune\` and
\`npm install @effetune/dsp\` always resolve the latest release; these docs describe
v${version}. The wheels, npm tarball, \`SHA256SUMS\`, and SPDX SBOM
(\`SBOM.spdx.json\`) for every tagged release are attached to the matching
[\`dsp-v\` GitHub Release](https://github.com/Frieve-A/effetune/releases?q=dsp-v).
The files themselves are not signed. Instead, each wheel, the npm tarball, and every
attached file has a GitHub build-provenance attestation (SLSA provenance signed through
Sigstore). The npm package also carries npm registry signatures and provenance, and the
PyPI wheels carry PyPI publish attestations.

To check downloaded release files, run these commands in their directory. The first
checks the files you downloaded against \`SHA256SUMS\`; the second requires the
[GitHub CLI](https://cli.github.com/). In an npm project, \`npm audit signatures\`
checks the registry signatures and provenance of the installed packages:

${codeBlock('console', `sha256sum --check --ignore-missing SHA256SUMS
gh attestation verify effetune-dsp-${version}.tgz -R Frieve-A/effetune
npm audit signatures`)}

\`sha256sum\` is not available in Windows PowerShell. There, print a file's hash with
the command below and compare it with that file's line in \`SHA256SUMS\`:

${codeBlock('powershell', `(Get-FileHash effetune-dsp-${version}.tgz -Algorithm SHA256).Hash.ToLower()`)}

The [live demo build manifest](/dsp/demo/build-manifest.json) records the package
name, version, DSP \`sourceDigest\`, and SHA-256 hashes of its served files. The
site copies the checkout's built package artifacts. To check whether the demo
uses the same processing files as an npm release, compare every manifest hash
under \`vendor/@effetune/dsp/\` with the corresponding file in that installed
package's \`dist/\` directory, including JavaScript, the worklet processor, WASM,
and metadata. A matching displayed version or WASM hash alone does not establish
that all these files are identical.
`);

  add('faq', `
**How do I install the registry release?** Each command installs the latest published
version of its package.

**Python package**

${codeBlock('console', 'pip install effetune')}

**JavaScript package**

${codeBlock('console', 'npm install @effetune/dsp')}

These docs describe v${version}. Pin that exact version when reproducibility matters,
for example \`pip install effetune==${version}\` or \`npm install @effetune/dsp@${version}\`.

**Why does my Python array fail?** Use finite C-contiguous planar \`float32\` shaped
\`(channels, frames)\`.

**Why was JavaScript audio rejected?** Every \`Float32Array\` sample must be finite.
\`NaN\` and positive or negative infinity are rejected before native processing, so a
bad stream block can be fixed and retried without resetting the stream.

**Why does Worklet loading fail?** Use HTTPS/localhost and verify same-origin URLs,
MIME types, CSP, processor/WASM/meta files, and a resumed AudioContext. Direct
\`file:\` loading is unsupported.

**Does the library decode, encode, resample, or call ffmpeg?** No.
Those are caller responsibilities. For loudness and true-peak readings, add an
\`AnalogMeter\` in Loudness or True Peak mode and subscribe to its telemetry.

**Why do offline and streaming output differ?** Offline starts fresh. Streams retain
history and require the same block/event schedule for reproduction.

**Why is an IR rejected?** Check resolver output, SHA-256, byte length, ETA1 topology,
rate, channel mapping, and the 32 MiB cap.

## Errors

\`ValidationError\` covers document/parameter failures, \`EffectError\` unknown effects,
\`AssetError\` resolver/asset failures, runtime errors backend failures, and state errors
invalid lifecycle operations. Show users a plain-language cause and next action; send
technical diagnostics to the developer console.
`);
  return pages;
}

function localizedOverview(locale, resource, version, permalink) {
  const coverage = resource.coverage.replaceAll('{version}', version);
  return [
    '---',
    'layout: dsp',
    `title: ${JSON.stringify(resource.title)}`,
    `description: ${JSON.stringify(coverage)}`,
    `lang: ${locale}`,
    `permalink: ${permalink}`,
    '---',
    '',
    `# ${resource.title}`,
    '',
    coverage,
    '',
    `Documentation version: **${version}**`,
    '',
    `- [${resource.fullDocs}](/dsp/)`,
    `- [${resource.demo}](/dsp/demo/)`,
    `- [${resource.chainSchema}](/dsp/schemas/chain-v1.schema.json)`,
    `- [${resource.bundleSchema}](/dsp/schemas/bundle-v1.schema.json)`,
    ''
  ].join('\n');
}

export function packageSummary(sources, surface) {
  const version = sources.npmPackage.version;
  const effectCount = sources.catalog.effects.length;
  if (surface === 'python') {
    return [
      'EffeTune is a deterministic audio-effects library backed by the same',
      `host-neutral C++20 DSP core used by the EffeTune application. Version ${version}`,
      `provides ${effectCount} semantic effect classes, ordered serial chains, stateful block`,
      'processing, semantic presets, bounded impulse-response bundles, and a small',
      'audio-file CLI.'
    ].join('\n');
  }
  if (surface === 'javascript') {
    return [
      'EffeTune DSP provides the same MIT-licensed C++ audio kernels used by EffeTune',
      'as a self-contained WebAssembly package for Node.js and evergreen browsers.',
      `Version ${version} exposes all ${effectCount} catalog types through the generic Chain and`,
      `\`createEffect\` APIs and ${sources.convenienceExports.exports.length} generated named convenience classes,`,
      'decoded analyzer telemetry, versioned semantic presets, deterministic seeds, and an AudioWorklet wrapper.'
    ].join('\n');
  }
  fail(`Unknown package summary surface: ${surface}`);
}

function replaceGeneratedBlock(source, descriptor, sources) {
  const begin = `<!-- BEGIN ${descriptor.marker} -->`;
  const end = `<!-- END ${descriptor.marker} -->`;
  const start = source.indexOf(begin);
  const finish = source.indexOf(end);
  if (start === -1 || finish === -1 || finish < start) {
    fail(`${descriptor.output} is missing the ${descriptor.marker} marker pair.`);
  }
  let contents;
  if (descriptor.summary) {
    contents = packageSummary(sources, descriptor.summary);
  } else {
    const snippet = read(resolveUnderRoot(
      path.join(docsDataRoot, 'snippets'),
      descriptor.snippet,
      `Non-route snippet ${descriptor.id}`
    ));
    const graphSnippet = descriptor.graphSnippet
      ? read(resolveUnderRoot(
          path.join(docsDataRoot, 'snippets'),
          descriptor.graphSnippet,
          `Non-route Graph snippet ${descriptor.id}`
        ))
      : null;
    contents = descriptor.language === 'markdown'
      ? snippet.trimEnd()
      : [
          ...(descriptor.install
            ? [codeBlock('console', descriptor.install), '']
            : []),
          codeBlock(descriptor.language, snippet),
          ...(graphSnippet
            ? [
                '',
                '### Graph v1 quickstart',
                '',
                'Graph v1 is opt-in routing for branching and merging:',
                '',
                codeBlock(descriptor.language, graphSnippet)
              ]
            : [])
        ].join('\n');
  }
  const replacement = [
    begin,
    contents,
    end
  ].join('\n');
  return source.slice(0, start) + replacement +
    source.slice(finish + end.length);
}

function publicCatalog(catalog, overlay) {
  return {
    ...catalog,
    effects: catalog.effects.map(effect => {
      const docs = overlay.effects[effect.type];
      const overlap = docsOverlayFields.filter(field => Object.hasOwn(effect, field));
      if (overlap.length) {
        fail(`Docs overlay collides with binding fields for ${effect.type}: ${overlap.join(', ')}`);
      }
      return {
        ...effect,
        displayName: docs.displayName,
        category: docs.category,
        summary: docs.summary,
        sourceGenerating: docs.sourceGenerating,
        ...(docs.slug ? { slug: docs.slug } : {})
      };
    })
  };
}

function llmsText(sources) {
  const { catalog, npmPackage } = sources;
  return [
    '# EffeTune DSP Library',
    '',
    `Version: ${npmPackage.version}`,
    'Python package: effetune',
    `npm package: ${npmPackage.name}`,
    `Catalog entries: ${catalog.effects.length}`,
    '',
    'Canonical resources:',
    '- https://effetune.frieve.com/dsp/',
    '- https://effetune.frieve.com/dsp/catalog/effects-v1.json',
    '- https://effetune.frieve.com/dsp/schemas/chain-v1.schema.json',
    '- https://effetune.frieve.com/dsp/schemas/graph-v1.schema.json',
    '- https://effetune.frieve.com/dsp/schemas/bundle-v1.schema.json',
    '- https://effetune.frieve.com/dsp/getting-started/python/',
    '- https://effetune.frieve.com/dsp/getting-started/javascript/',
    '- https://effetune.frieve.com/dsp/concepts/determinism/',
    '- https://effetune.frieve.com/dsp/reference/graph-v1/',
    '- https://effetune.frieve.com/dsp/reference/compatibility/',
    '',
    'MCP, resampling, and ffmpeg APIs are not implemented. Loudness and true-peak readings are available only as AnalogMeter telemetry.',
    ''
  ].join('\n');
}

function navYaml(routes) {
  const byId = routeMap(routes);
  const lines = ['# Generated from examples/dsp-library/docs/routes-v0.1.json.', 'groups:'];
  for (const group of routes.navigation.groups) {
    lines.push(`  - label: ${JSON.stringify(group.label)}`, '    links:');
    for (const id of group.routeIds) {
      const route = byId.get(id);
      lines.push(
        `      - title: ${JSON.stringify(route.title)}`,
        `        url: ${JSON.stringify(route.path)}`
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

export function generatedOutputs(sources) {
  const { catalog, overlay, mapping, routes, locales, npmPackage } = sources;
  const version = npmPackage.version;
  routeMap(routes);
  const appSections = extractAppSections(catalog, overlay, mapping);
  const outputs = staticPages(sources);
  outputs.set(
    routeOutput(routes, 'landing'),
    landingPage(catalog, version, sources.convenienceExports)
  );
  outputs.set(
    routeOutput(routes, 'effects'),
    effectsIndex(catalog, overlay)
  );
  for (const effect of catalog.effects) {
    const entry = overlay.effects[effect.type];
    const slug = entry.slug ?? slugForType(effect.type);
    outputs.set(
      routeOutput(routes, 'effect', { 'effect-slug': slug }),
      effectPage(effect, entry, appSections.get(effect.type))
    );
  }
  outputs.set(
    routeOutput(routes, 'catalog'),
    `${JSON.stringify(publicCatalog(catalog, overlay), null, 2)}\n`
  );
  outputs.set(routeOutput(routes, 'llms'), llmsText(sources));
  outputs.set(
    resolveUnderRoot(repoRoot, routes.navigation.output, 'Navigation output'),
    navYaml(routes)
  );
  for (const locale of routes.localizedOverviews.locales) {
    const relative = routes.localizedOverviews.output.replace('{locale}', locale);
    const permalink = expandPublicPath(
      routes.localizedOverviews.path,
      { locale },
      `Localized overview path ${locale}`
    );
    outputs.set(
      resolveUnderRoot(repoRoot, relative, `Localized overview output ${locale}`),
      localizedOverview(
        locale,
        locales[locale] ?? locales.en,
        version,
        permalink
      )
    );
  }
  for (const descriptor of routes.nonRouteOutputs) {
    const filePath = resolveUnderRoot(
      repoRoot,
      descriptor.output,
      `Non-route output ${descriptor.id}`
    );
    outputs.set(
      filePath,
      replaceGeneratedBlock(
        outputs.get(filePath) ?? read(filePath),
        descriptor,
        sources
      )
    );
  }
  const declared = new Set([
    ...routes.routes
      .filter(route => route.status === 'launch' && route.output && !route.dynamic)
      .map(route => resolveUnderRoot(
        repoRoot,
        route.output,
        `Route ${route.id} output`
      )),
    ...catalog.effects.map(effect => {
      const docs = overlay.effects[effect.type];
      return routeOutput(routes, 'effect', {
        'effect-slug': docs.slug ?? slugForType(effect.type)
      });
    }),
    ...routes.localizedOverviews.locales.map(locale => resolveUnderRoot(
      repoRoot,
      routes.localizedOverviews.output.replace('{locale}', locale),
      `Localized overview output ${locale}`
    )),
    resolveUnderRoot(repoRoot, routes.navigation.output, 'Navigation output'),
    ...routes.nonRouteOutputs.map(descriptor =>
      resolveUnderRoot(
        repoRoot,
        descriptor.output,
        `Non-route output ${descriptor.id}`
      )
    )
  ]);
  const actual = new Set(outputs.keys());
  const undeclared = [...actual].filter(filePath => !declared.has(filePath));
  const missing = [...declared].filter(filePath => !actual.has(filePath));
  if (undeclared.length || missing.length) {
    fail(`Generator output contract mismatch: undeclared=${undeclared.length}, missing=${missing.length}.`);
  }
  return outputs;
}

function updateOutputs(outputs, check) {
  const stale = [];
  for (const [filePath, contents] of outputs) {
    const current = fs.existsSync(filePath) ? read(filePath) : null;
    if (current === contents) continue;
    stale.push(path.relative(repoRoot, filePath).replaceAll('\\', '/'));
    if (!check) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, contents, 'utf8');
    }
  }
  return stale;
}

export function runDocsGenerator({ check = false } = {}) {
  const sources = loadSources();
  const outputs = generatedOutputs(sources);
  const stale = updateOutputs(outputs, check);
  return { sources, outputs, stale };
}

function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter(argument => argument !== '--check');
  if (unknown.length) fail(`Unknown argument(s): ${unknown.join(', ')}`);
  const check = args.includes('--check');
  const { sources, stale } = runDocsGenerator({ check });
  if (check && stale.length) {
    console.error('DSP documentation outputs are stale:');
    for (const file of stale) console.error(`  ${file}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `${check ? 'Checked' : 'Generated'} ${sources.catalog.effects.length} effect pages ` +
    `and the v${sources.npmPackage.version} DSP documentation tree.`
  );
}

const isMain = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
