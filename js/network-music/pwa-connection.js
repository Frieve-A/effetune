import { isIOSHost } from '../ios/bridge.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const directMedia = new Set();

export function registerPwaDirectMedia(url) {
  directMedia.add(url);
  return () => directMedia.delete(url);
}

export function networkMusicError(code) {
  return Object.assign(new Error('The network music request could not be completed.'), { code, networkMusic: true });
}

export function isPrivateNetworkIPv4(host) {
  const parts = String(host).split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || a === 127 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 100 && b >= 64 && b <= 127;
}

function isAllowedEndpoint(url) {
  if (isPrivateNetworkIPv4(url.hostname)) return true;
  // A hostname is accepted only through an explicit encrypted registration.
  return ['https:', 'wss:'].includes(url.protocol) && !/^[\d.]+$/.test(url.hostname) &&
    !url.hostname.includes(':') && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(url.hostname);
}

export function parsePwaPairingLink(input) {
  if (typeof input !== 'string' || input.length > 1024) throw networkMusicError('invalidPairingLink');
  let url;
  try { url = new URL(input.trim()); } catch { throw networkMusicError('invalidPairingLink'); }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash ||
      !isAllowedEndpoint(url) || ['http:', 'ws:'].includes(url.protocol) && !url.port || !['/', '/remote.html'].includes(url.pathname) ||
      [...url.searchParams.keys()].some(key => key !== 't') || url.searchParams.getAll('t').length !== 1 ||
      !TOKEN_PATTERN.test(url.searchParams.get('t'))) throw networkMusicError('invalidPairingLink');
  const protocol = ['https:', 'wss:'].includes(url.protocol) ? 'https:' : 'http:';
  return { origin: `${protocol}//${url.host}`, token: url.searchParams.get('t') };
}

export function validatePwaMediaUrl(value, origin = null) {
  let url;
  try { url = new URL(value); } catch { throw networkMusicError('invalidMediaSource'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search ||
      !isAllowedEndpoint(url) || origin !== null && url.origin !== origin ||
      !/^\/pwa\/v1\/(?:media|artwork)\/[A-Za-z0-9_-]{16,8192}$/.test(url.pathname)) {
    throw networkMusicError('invalidMediaSource');
  }
  return url.href;
}

export function isPwaNetworkMediaUrl(value) {
  if (directMedia.has(value) || isIOSMusicResource(value, 'stream')) return true;
  try { return validatePwaMediaUrl(value).includes('/pwa/v1/media/'); } catch { return false; }
}

export function isPwaNetworkArtworkUrl(value) {
  if (isIOSMusicResource(value, 'artwork')) return true;
  try { return validatePwaMediaUrl(value).includes('/pwa/v1/artwork/'); } catch { return false; }
}

function isIOSMusicResource(value, method) {
  if (!isIOSHost()) return false;
  try {
    const url = new URL(value);
    return url.origin === window.location.origin && !url.username && !url.password && !url.hash &&
      url.pathname === `/subsonic/${method}` && url.searchParams.get('source')?.startsWith('subsonic:') === true &&
      Boolean(url.searchParams.get('id'));
  } catch { return false; }
}
