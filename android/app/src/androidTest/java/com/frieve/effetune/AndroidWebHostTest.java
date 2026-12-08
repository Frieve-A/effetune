package com.frieve.effetune;

import static org.junit.Assert.*;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.view.ViewGroup;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.lang.reflect.Field;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class AndroidWebHostTest {
    private static final AtomicInteger NEXT_REQUEST = new AtomicInteger();
    private static final ThreadLocal<Integer> PENDING_REQUEST = new ThreadLocal<>();

    @Test public void playlistNameDialogFitsAboveTheKeyboard() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            awaitReady(scenario);
            int fullHeight = Integer.parseInt(evaluate(scenario, "window.innerHeight"));
            execute(scenario, """
                (async () => {
                    await window.uiManager.showLibraryView({ focusSearch: false });
                    window.playlistNameResult = window.uiManager.libraryView.promptText('library.prompt.playlistName');
                    const rect = document.querySelector('.library-prompt-input').getBoundingClientRect();
                    return { x: Math.round((rect.left + rect.width / 2) * devicePixelRatio),
                        y: Math.round((rect.top + rect.height / 2) * devicePixelRatio) };
                })()
                """);
            JSONObject inputCenter = result(scenario);
            int[] origin = new int[2];
            scenario.onActivity(activity -> {
                ViewGroup content = activity.findViewById(android.R.id.content);
                content.getChildAt(0).getLocationOnScreen(origin);
            });
            String tap = "input tap " + (origin[0] + inputCenter.getInt("x")) + " " + (origin[1] + inputCenter.getInt("y"));
            try (var output = new ParcelFileDescriptor.AutoCloseInputStream(
                    InstrumentationRegistry.getInstrumentation().getUiAutomation().executeShellCommand(tap))) {
                assertEquals(-1, output.read());
            }

            boolean dialogFits = false;
            long deadline = SystemClock.elapsedRealtime() + 5000;
            while (SystemClock.elapsedRealtime() < deadline) {
                dialogFits = "true".equals(evaluate(scenario, String.format(Locale.ROOT, """
                    (() => {
                        const viewport = window.visualViewport;
                        return window.innerHeight < %d && ['.library-prompt-input', '.library-prompt-ok', '.library-prompt-cancel'].every(selector => {
                            const rect = document.querySelector(selector).getBoundingClientRect();
                            return rect.top >= viewport.offsetTop && rect.bottom <= viewport.offsetTop + viewport.height;
                        });
                    })()
                    """, fullHeight)));
                if (dialogFits) break;
                Thread.sleep(50);
            }
            assertTrue("The playlist name input and buttons must fit above the keyboard", dialogFits);
            execute(scenario, """
                (async () => {
                    document.querySelector('.library-prompt-input').value = 'Keyboard test';
                    document.querySelector('.library-prompt-ok').click();
                    return { name: await window.playlistNameResult };
                })()
                """);
            assertEquals("Keyboard test", result(scenario).getString("name"));
            scenario.onActivity(activity -> WindowCompat.getInsetsController(activity.getWindow(), activity.getWindow().getDecorView())
                    .hide(WindowInsetsCompat.Type.ime()));
            deadline = SystemClock.elapsedRealtime() + 5000;
            while (SystemClock.elapsedRealtime() < deadline) {
                if ("true".equals(evaluate(scenario, "window.innerHeight === " + fullHeight))) return;
                Thread.sleep(50);
            }
            fail("The WebView must return to its original height when the keyboard closes");
        }
    }

    @Test public void screenStayOnCommandSetsAndClearsTheWebViewFlag() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            scenario.onActivity(activity -> {
                WebView view = (WebView) ((android.view.ViewGroup) activity.findViewById(android.R.id.content)).getChildAt(0);
                for (boolean enabled : new boolean[]{true, false}) {
                    activity.dispatch(AudioService.object("command", "window.keepScreenOn",
                            "payload", AudioService.object("enabled", enabled)), (result, error) -> assertNull(error));
                    assertEquals(enabled, view.getKeepScreenOn());
                }
            });
        }
    }

    @Test public void destroyedActivityRejectsQueuedBridgeAndDocumentRequests() throws Exception {
        MainActivity[] activity = new MainActivity[1];
        WebHostBridge[] bridge = new WebHostBridge[1];
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            scenario.onActivity(current -> {
                activity[0] = current;
                try {
                    java.lang.reflect.Field field = MainActivity.class.getDeclaredField("bridge");
                    field.setAccessible(true);
                    bridge[0] = (WebHostBridge) field.get(current);
                } catch (Exception error) { throw new AssertionError(error); }
            });
        }
        assertNotNull(bridge[0]);
        JSONObject request = new JSONObject().put("version", 1).put("id", "late-document")
                .put("command", "documents.stat").put("payload", new JSONObject().put("uri", "content://closed/document"));
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
            try {
                java.lang.reflect.Method receive = WebHostBridge.class.getDeclaredMethod("receive",
                        androidx.webkit.WebMessageCompat.class, android.net.Uri.class, boolean.class,
                        androidx.webkit.JavaScriptReplyProxy.class);
                receive.setAccessible(true);
                receive.invoke(bridge[0], new androidx.webkit.WebMessageCompat(request.toString()),
                        android.net.Uri.parse(WebHostBridge.ORIGIN), true, null);
                activity[0].dispatch(request, (result, error) -> {
                    assertNull(result);
                    assertNotNull(error);
                    assertEquals("unavailable", error.code);
                });
            } catch (Exception error) { throw new AssertionError(error); }
        });
    }

    @Test public void unavailableHostedPluginsKeepStateDuringNativeRepack() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            awaitReady(scenario);
            execute(scenario, """
                (async () => {
                    const { getAndroidBridge } = await import('https://appassets.androidplatform.net/assets/web/js/android/bridge.js');
                    const { prepareAndroidPipeline } = await import('https://appassets.androidplatform.net/assets/web/js/android/pipeline.js');
                    const bridge = getAndroidBridge(), manager = window.audioManager;
                    const prepare = pipeline => ({ ...prepareAndroidPipeline(pipeline, {
                        sampleRate: manager.snapshot.sampleRate, masterBypass: manager.masterBypass }), slot: manager.currentPipeline });
                    const saved = prepare(manager.pipeline);
                    const vst = window.pluginManager.createPlugin('VST 3', { audioHostActive: false });
                    const au = window.pluginManager.createPlugin('Audio Unit', { audioHostActive: false });
                    vst.setParameters({ cid: 'EFFE7E01000000000000000000000001', st: 'dnN0' });
                    au.setParameters({ cid: '415546587465737445666672', st: 'YXU=' });
                    try {
                        await bridge.request('pipeline.set', prepare([vst, au]));
                        await bridge.request('pipeline.bypass', { bypass: true });
                        await bridge.request('pipeline.bypass', { bypass: false });
                        const snapshot = await bridge.request('snapshot.get');
                        return { plugins: snapshot.pipelines[snapshot.slot] };
                    } finally {
                        await bridge.request('pipeline.set', saved);
                    }
                })()
                """);
            JSONArray restored = result(scenario).getJSONArray("plugins");
            assertEquals(2, restored.length());
            NativeParameterPacker packer = new NativeParameterPacker(
                    InstrumentationRegistry.getInstrumentation().getTargetContext());
            String[] types = {"Vst3Plugin", "AuPlugin"};
            String[] states = {"dnN0", "YXU="};
            for (int i = 0; i < restored.length(); i++) {
                JSONObject record = restored.getJSONObject(i);
                assertEquals(types[i], record.getString("type"));
                assertTrue(record.getBoolean("skip"));
                assertFalse(packer.mustProcess(record));
                record.remove("skip");
                packer.packRecord(record);
                assertTrue(record.getBoolean("skip"));
                assertEquals(0, record.getJSONArray("parameterValues").length());
                assertEquals(states[i], record.getJSONObject("parameters").getString("st"));
            }
        }
    }

    @Test public void webMessagePipelineAudioAndRecreationUseServiceState() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            awaitReady(scenario);
            execute(scenario, """
                (async () => {
                    const { getAndroidBridge } = await import('https://appassets.androidplatform.net/assets/web/js/android/bridge.js');
                    const { prepareAndroidPipeline } = await import('https://appassets.androidplatform.net/assets/web/js/android/pipeline.js');
                    const bridge = getAndroidBridge(), manager = window.audioManager;
                    const saved = prepareAndroidPipeline(manager.pipeline, { sampleRate: 48000, masterBypass: manager.masterBypass });
                    saved.slot = manager.currentPipeline;
                    const volume = window.pluginManager.createPlugin('Volume', { audioHostActive: false });
                    volume.setParameters({ vl: -9 });
                    const payload = prepareAndroidPipeline([volume], { sampleRate: 48000 });
                    payload.slot = saved.slot;
                    await bridge.request('pipeline.set', payload);
                    const started = await bridge.request('audio.start');
                    try {
                        const baseline = await bridge.request('audio.clock');
                        const deadline = performance.now() + 5000;
                        while (performance.now() < deadline) {
                            const next = await bridge.request('audio.clock');
                            if (next.frame > baseline.frame) return { saved, started: started.powerState, advanced: true };
                            await new Promise(resolve => setTimeout(resolve, 25));
                        }
                        throw new Error(`Native audio clock did not advance from frame ${baseline.frame}`);
                    } finally {
                        await bridge.request('audio.stop');
                    }
                })()
                """);
            JSONObject first = result(scenario); assertEquals("ACTIVE", first.getString("started")); assertTrue(first.getBoolean("advanced"));
            try {
                scenario.recreate(); awaitReady(scenario);
                execute(scenario, "import('https://appassets.androidplatform.net/assets/web/js/android/bridge.js').then(m=>m.getAndroidBridge().request('snapshot.get'))");
                JSONObject restored = result(scenario);
                org.json.JSONArray selected = restored.getJSONObject("pipelines").getJSONArray(restored.getString("slot"));
                assertEquals(1, selected.length());
                assertEquals(-9, selected.getJSONObject(0).getJSONObject("parameters").getDouble("vl"), 0);
                // A new Service starts output once when the UI is ready.
                assertEquals("ACTIVE", restored.getString("powerState"));
            } finally {
                execute(scenario, "import('https://appassets.androidplatform.net/assets/web/js/android/bridge.js').then(m=>m.getAndroidBridge().request('pipeline.set'," + first.getJSONObject("saved").toString() + "))"); result(scenario);
            }
        }
    }
    @Test public void nativeAnalyzerAndFaultEventsReachEditedUiPluginIds() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            awaitReady(scenario);
            execute(scenario, "(async()=>{const {getAndroidBridge}=await import('https://appassets.androidplatform.net/assets/web/js/android/bridge.js');const {prepareAndroidPipeline}=await import('https://appassets.androidplatform.net/assets/web/js/android/pipeline.js');const b=getAndroidBridge(),m=window.audioManager;const saved=prepareAndroidPipeline(m.pipeline,{sampleRate:48000,masterBypass:m.masterBypass});saved.slot=m.currentPipeline;try{const oscillator=window.pluginManager.createPlugin('Oscillator',{audioHostActive:false}),section=window.pluginManager.createPlugin('Section',{audioHostActive:false}),meter=window.pluginManager.createPlugin('Level Meter',{audioHostActive:false}),tube=window.pluginManager.createPlugin('Tube Simulator',{audioHostActive:false});oscillator.id=5001;section.id=5002;meter.id=5003;tube.id=5004;oscillator.setParameters({vl:-12,fr:440});tube.setParameters({mx:0});const payload=prepareAndroidPipeline([oscillator,section,meter,tube],{sampleRate:48000});payload.slot=saved.slot;m.acceptSnapshot(await b.request('pipeline.set',payload));await m.restoreNativePipeline();await b.request('telemetry.configure',{visible:true});const initialPackets=m.telemetryHub.stats.packets;await b.request('audio.start');const deadline=performance.now()+15000;let display,fault;do{display=m.pipeline.find(p=>p.id===5003);fault=m.pipeline.find(p=>p.id===5004);if(m.telemetryHub.stats.packets>initialPackets&&display?.lv?.length&&m.nativeRuntimeEvents.has(5004))break;await new Promise(r=>setTimeout(r,50));}while(performance.now()<deadline);return {levels:display.lv,hasCanvas:document.querySelectorAll('canvas').length>0,faultDelivered:m.nativeRuntimeEvents.has(5004),fault:fault.circuitFault,malformed:m.telemetryHub.stats.malformedPackets,diagnostic:{stats:m.telemetryHub.getStats(),subscribers:[...m.telemetryHub.subscribers.keys()],enabled:display.enabled,section:display._sectionEnabled,tapId:display._dspTelemetryTapId,revision:m.snapshot?.revision,bypass:m.snapshot?.masterBypass,power:m.snapshot?.powerState}};}finally{await b.request('audio.stop');m.acceptSnapshot(await b.request('pipeline.set',saved));await m.restoreNativePipeline();}})()");
            JSONObject actual = result(scenario, 20000);
            assertTrue(actual.toString(), actual.getJSONArray("levels").length() > 0);
            assertTrue(actual.toString(), actual.getJSONArray("levels").getDouble(0) > -30);
            assertTrue(actual.getBoolean("hasCanvas")); assertTrue(actual.getBoolean("faultDelivered"));
            assertEquals("none", actual.getJSONObject("fault").getString("cause")); assertEquals(0, actual.getInt("malformed"));
        }
    }

    @Test public void telemetryDeliveryWaitsForWebViewAckWithoutBlockingCommands() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            awaitReady(scenario);
            execute(scenario, """
                (async () => {
                    const { getAndroidBridge } = await import('https://appassets.androidplatform.net/assets/web/js/android/bridge.js');
                    const { prepareAndroidPipeline } = await import('https://appassets.androidplatform.net/assets/web/js/android/pipeline.js');
                    const bridge = getAndroidBridge(), manager = window.audioManager;
                    const prepare = (pipeline, masterBypass = false) => ({ ...prepareAndroidPipeline(pipeline, {
                        sampleRate: manager.snapshot.sampleRate, masterBypass }), slot: manager.currentPipeline });
                    const saved = prepare(manager.pipeline, manager.snapshot.masterBypass);
                    const receive = bridge.receive;
                    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
                    let held, resumed, released = false, messages = 0;
                    const until = async predicate => {
                        const deadline = performance.now() + 5000;
                        while (!predicate() && performance.now() < deadline) await wait(20);
                        if (!predicate()) throw new Error('Timed out waiting for a telemetry delivery');
                    };
                    try {
                        const oscillator = window.pluginManager.createPlugin('Oscillator', { audioHostActive: false });
                        oscillator.setParameters({ vl: -30, fr: 440 });
                        const meter = window.pluginManager.createPlugin('Level Meter', { audioHostActive: false });
                        manager.acceptSnapshot(await bridge.request('pipeline.set', prepare([oscillator, meter])));
                        await manager.restoreNativePipeline();
                        bridge.receive = function (text) {
                            const message = JSON.parse(text);
                            if (message.event === 'telemetry') messages++;
                            if (message.telemetryDelivery) {
                                if (!released) { held ??= { text, message }; return; }
                                resumed ??= message;
                            }
                            return receive.call(this, text);
                        };
                        await bridge.request('telemetry.configure', { visible: true, displayHidden: false });
                        await bridge.request('audio.start');
                        await until(() => held);
                        const before = messages;
                        await wait(300);
                        const snapshot = await bridge.request('snapshot.get');
                        const whileUnacknowledged = messages - before;
                        released = true;
                        receive.call(bridge, held.text);
                        await until(() => resumed);
                        return { whileUnacknowledged, snapshotReceived: Number.isInteger(snapshot.revision),
                            recovered: resumed.telemetryDelivery > held.message.telemetryDelivery &&
                                resumed.data.endFrame > held.message.data.endFrame };
                    } finally {
                        bridge.receive = receive;
                        if (held && !released) receive.call(bridge, held.text);
                        await bridge.request('audio.stop');
                        manager.acceptSnapshot(await bridge.request('pipeline.set', saved));
                        await manager.restoreNativePipeline();
                    }
                })()
                """);
            JSONObject actual = result(scenario, 20000);
            assertEquals(0, actual.getInt("whileUnacknowledged"));
            assertTrue(actual.getBoolean("snapshotReceived"));
            assertTrue(actual.getBoolean("recovered"));
        }
    }

    @Test public void silentStatelessPipelineSuspendsAndFreshResumeRestartsDeadline() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            awaitReady(scenario);
            execute(scenario, """
                (async () => {
                    const { getAndroidBridge } = await import('https://appassets.androidplatform.net/assets/web/js/android/bridge.js');
                    const { prepareAndroidPipeline } = await import('https://appassets.androidplatform.net/assets/web/js/android/pipeline.js');
                    const bridge = getAndroidBridge(), manager = window.audioManager;
                    const saved = prepareAndroidPipeline(manager.pipeline, { sampleRate: 48000, masterBypass: manager.masterBypass });
                    saved.slot = manager.currentPipeline;
                    try {
                        const volume = window.pluginManager.createPlugin('Volume', { audioHostActive: false });
                        const payload = prepareAndroidPipeline([volume], { sampleRate: 48000 });
                        payload.slot = saved.slot;
                        await bridge.request('pipeline.set', payload);
                        await bridge.request('audio.input', { deviceId: -1 });
                        await bridge.request('audio.configure', { powerSettings: { mode: 'maximum', silenceThresholdDb: -80, fullSuspendDelaySeconds: 300 } });
                        await bridge.request('audio.start');
                        const deadline = performance.now() + 8000;
                        let idle = await bridge.request('snapshot.get');
                        while (idle.powerState !== 'SUSPENDED' && performance.now() < deadline) {
                            await new Promise(resolve => setTimeout(resolve, 50));
                            idle = await bridge.request('snapshot.get');
                        }
                        await bridge.request('audio.start');
                        // Let the observer check the previous idle deadline again after restart.
                        await new Promise(resolve => setTimeout(resolve, 200));
                        const resumed = await bridge.request('snapshot.get');
                        return { idle: idle.powerState, resumed: resumed.powerState };
                    } finally {
                        await bridge.request('audio.stop');
                        await bridge.request('audio.configure', { powerSettings: { mode: 'balanced', silenceThresholdDb: -80, fullSuspendDelaySeconds: 300 } });
                        manager.acceptSnapshot(await bridge.request('pipeline.set', saved));
                        await manager.restoreNativePipeline();
                    }
                })()
                """);
            JSONObject actual = result(scenario); assertEquals("SUSPENDED", actual.getString("idle")); assertEquals("ACTIVE", actual.getString("resumed"));
        }
    }

    static void awaitReady(ActivityScenario<MainActivity> scenario) throws Exception {
        long deadline = SystemClock.elapsedRealtime() + 45000;
        long remaining;
        while ((remaining = deadline - SystemClock.elapsedRealtime()) > 0) {
            if ("true".equals(evaluate(scenario, "Boolean(window.app?.initialized && window.audioManager?.snapshot && window.pluginManager?.isPluginAvailable('Volume') && window.pipelineManager)", remaining, "initializing the app"))) return;
            Thread.sleep(100);
        }
        fail("Bundled Android UI did not initialize");
    }
    static void execute(ActivityScenario<MainActivity> scenario, String promise) throws Exception {
        int id = NEXT_REQUEST.incrementAndGet();
        String script = "window.__hostTestRequest=" + id + ";Promise.resolve().then(()=> (" + promise + ")).then("
                + "value=>{if(window.__hostTestRequest===" + id + ")window.__hostTestResult={id:" + id + ",value}},"
                + "error=>{if(window.__hostTestRequest===" + id + ")window.__hostTestResult={id:" + id + ",error:String(error)}});void 0";
        // Completion is the matching promise result, not the evaluation callback for void 0.
        postEvaluation(scenario, script, null);
        PENDING_REQUEST.set(id);
    }
    static JSONObject result(ActivityScenario<MainActivity> scenario) throws Exception { return result(scenario, 15000); }
    static JSONObject result(ActivityScenario<MainActivity> scenario, long timeoutMs) throws Exception {
        Integer id = PENDING_REQUEST.get();
        assertNotNull("No WebView test request is pending", id);
        long deadline = SystemClock.elapsedRealtime() + timeoutMs;
        String script = "JSON.stringify(window.__hostTestResult?.id===" + id + "?window.__hostTestResult:null)";
        try {
            long remaining;
            while ((remaining = deadline - SystemClock.elapsedRealtime()) > 0) {
                String encoded = evaluate(scenario, script, remaining, "reading the result of request " + id);
                if (encoded != null && !encoded.equals("null") && !encoded.equals("\"null\"")) {
                    JSONObject response = new JSONObject((String) new JSONTokener(encoded).nextValue());
                    assertFalse(response.optString("error"), response.has("error")); return response.getJSONObject("value");
                }
                Thread.sleep(50);
            }
            throw new AssertionError("WebView request " + id + " did not produce a result within " + timeoutMs + " ms");
        } finally {
            PENDING_REQUEST.remove();
        }
    }
    static String evaluate(ActivityScenario<MainActivity> scenario, String script) throws Exception {
        return evaluate(scenario, script, 5000, "evaluating the test expression");
    }
    static String evaluate(ActivityScenario<MainActivity> scenario, String script, long timeoutMs, String phase) throws Exception {
        AtomicReference<String> output = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        postEvaluation(scenario, script, value -> { output.set(value); done.countDown(); });
        assertTrue("WebView did not respond within " + timeoutMs + " ms while " + phase, done.await(timeoutMs, TimeUnit.MILLISECONDS));
        return output.get();
    }
    static void postEvaluation(ActivityScenario<MainActivity> scenario, String script, ValueCallback<String> callback) {
        scenario.onActivity(activity -> {
            try { Field field = MainActivity.class.getDeclaredField("webView"); field.setAccessible(true); ((WebView) field.get(activity)).evaluateJavascript(script, callback); }
            catch (Exception error) { throw new RuntimeException(error); }
        });
    }
}
