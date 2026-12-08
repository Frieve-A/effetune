package com.frieve.effetune;

/** Single delivery credit shared by the Service control thread and the WebView UI thread. */
final class TelemetryDelivery<Page> {
    private Page page;
    private long nextToken;
    private long pendingToken;

    synchronized boolean acceptPage(Page next) {
        if (next == null) return false;
        if (next != page) {
            // The active recipient changes, so the previous delivery credit no longer applies.
            closePage();
            page = next;
        }
        return true;
    }

    synchronized void closePage() {
        page = null;
        pendingToken = 0;
    }

    synchronized long begin() {
        if (page == null || pendingToken != 0) return 0;
        return pendingToken = ++nextToken;
    }

    synchronized Page recipient(long token) { return token != 0 && pendingToken == token ? page : null; }

    synchronized void acknowledge(Page sender, long token) {
        if (sender == page) complete(token);
    }

    synchronized void complete(long token) {
        if (pendingToken == token) pendingToken = 0;
    }
}
