import { createFolderDirKey } from '../../js/ui/library/library-view-shared.js';
import { createReferenceTrack } from './reference-fixture.mjs';

export function p95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];
}

export async function measureScopedSearch(repository, { count, seed, samples }) {
  const track = createReferenceTrack(count > 997 ? 997 : 0, seed);
  const folderPath = track.relativePath.split('/')[0];
  const scope = { folderSubtreeKey: createFolderDirKey(track.folderId, folderPath) };
  const searches = { rare: track.title, common: 'tr' };
  const result = {};
  for (const [frequency, query] of Object.entries(searches)) {
    const trackOptions = { query, sort: 'title', direction: 'asc', limit: 100 };
    const entityOptions = { trackQuery: query, sort: 'name', direction: 'asc', limit: 100 };
    const cases = {
      tracks: () => repository.queryTracks(trackOptions),
      albums: () => repository.queryEntities({ ...entityOptions, type: 'album' }),
      artists: () => repository.queryEntities({ ...entityOptions, type: 'artist' }),
      folder: () => repository.queryTracks({ ...trackOptions, scope })
    };
    const measurements = {};
    for (const [name, readFirstPage] of Object.entries(cases)) {
      const firstPageSamples = [];
      const countSamples = [];
      let matchingCount = null;
      for (let index = 0; index < samples; index += 1) {
        const started = performance.now();
        const page = await readFirstPage();
        firstPageSamples.push(performance.now() - started);
        try {
          const started = performance.now();
          const response = await repository.getContextCount({ contextToken: page.contextToken });
          countSamples.push(performance.now() - started);
          const total = response.totalCount;
          if (!Number.isSafeInteger(total) || total < 1 || page.rows.length !== Math.min(total, 100) ||
              (matchingCount !== null && total !== matchingCount)) {
            throw new Error(`Scoped search returned inconsistent results for ${name}: ${query}`);
          }
          matchingCount = total;
        } finally {
          await repository.releaseContext(page.contextToken);
        }
      }
      measurements[name] = {
        firstPageP95Ms: p95(firstPageSamples),
        countP95Ms: p95(countSamples),
        matchingCount
      };
    }
    const expectedTrackCount = frequency === 'rare' ? 1 : count;
    if (measurements.tracks.matchingCount !== expectedTrackCount ||
        Object.values(measurements).some(item => item.matchingCount > expectedTrackCount)) {
      throw new Error(`Scoped search counts did not match the fixture for ${query}`);
    }
    result[frequency] = { query, ...measurements };
  }
  return { folderPath, ...result };
}
