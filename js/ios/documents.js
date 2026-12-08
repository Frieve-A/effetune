import { IOS_ORIGIN, isIOSHost } from './bridge.js';

export function isIOSDocumentUri(uri) {
    return typeof uri === 'string' && uri.startsWith('content://effetune-ios/tree/');
}

export function getIOSDocumentMediaUrl(uri) {
    if (!isIOSHost() || !isIOSDocumentUri(uri)) return null;
    const url = new URL('/media', IOS_ORIGIN);
    url.searchParams.set('uri', uri);
    return url.href;
}
