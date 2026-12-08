// Page supply for one sample stream of a native engine, shared by the live and offline
// engines. `request(type, replyType, payload, transfer)` resolves with the engine reply;
// `current()` turns false once the stream is retired.
export function sampleStreamSupply({ pluginId, generation, operationRevision, replayEpoch }, request,
    current = () => true) {
    return {
        publish: async page => {
            if (!current()) return false;
            const answer = await request('sfzPublishPage', 'sfzStreamPagesPublished',
                { pluginId, operationRevision, replayEpoch, generation, page }, [page.pcm.buffer]);
            return current() && answer?.ok === true;
        },
        // Serves one poll; resolves with the number of pages requested, or null once retired.
        poll: async provider => {
            const answer = await request('sfzPollPages', 'sfzStreamRequests', { pluginId, generation });
            if (!current()) return null;
            if (!answer?.ok) throw new Error('The sample request channel was closed');
            await provider.requestPages(answer.requests);
            return answer.requests.length;
        }
    };
}
