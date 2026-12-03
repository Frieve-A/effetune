# Android listening focus verifier

This separate APK (`com.frieve.effetune.listeningfocus`) produces the three focus requests used in the EffeTune listening trials.

Set `ANDROID_HOME` to an Android SDK with platform 37 and Build Tools 36.0.0. Use JDK 17 on `PATH` or set `JAVA_HOME`. Build from the repository root with `node tools/android/listening-focus/build.mjs`. The APK and its local test-signing key are under `out/android/listening-focus/`.

Install on the identified trial handset with `adb -s SERIAL install -r out/android/listening-focus/listening-focus.apk`. With EffeTune already playing on the intended external route, open **Listening Focus Test** from the launcher and choose a mode. **Start 10-second tone** requests focus. Repeat the same action with the silent WAV as the negative control.

Collect its log with `adb -s SERIAL logcat -d -s ListeningFocus:I`. Each trial records the requested mode, focus and abandonment results, callback changes, available routed device changes, and the start and stop of the mono 400 Hz tone (10% digital peak). Event times use Android's elapsed-realtime clock. Use the external recording to establish the times at which the sound actually reached the device. Repeat trials with a denied request, an interruption, a timeout, or failed cleanup.
