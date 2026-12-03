package com.frieve.effetune.listeningfocus;

import android.app.Activity;
import android.graphics.Insets;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRouting;
import android.media.AudioTrack;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;

public final class FocusActivity extends Activity {
    private static final String TAG = "ListeningFocus";
    private static final int SAMPLE_RATE = 48_000;
    private static final int TONE_HZ = 400;
    private static final int DURATION_MS = 10_000;
    private static final int TONE_FRAMES = SAMPLE_RATE * DURATION_MS / 1_000;
    private static final double PEAK = 0.10;
    private static final AudioAttributes MEDIA = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build();

    private final Handler main = new Handler(Looper.getMainLooper());
    private AudioManager audioManager;
    private RadioGroup modes;
    private Button start;
    private TextView status;
    private Trial active;

    private final class Trial {
        final long id = SystemClock.elapsedRealtime();
        final int mode;
        final AudioFocusRequest request;
        final Runnable timeout = () -> finish(this, "marker_timeout", "The test tone did not finish. Try again.");
        AudioTrack track;
        boolean abandon;
        boolean playing;

        Trial(int mode) {
            this.mode = mode;
            request = new AudioFocusRequest.Builder(mode)
                    .setAudioAttributes(MEDIA)
                    .setAcceptsDelayedFocusGain(false)
                    .setWillPauseWhenDucked(true)
                    .setOnAudioFocusChangeListener(change -> focusChanged(this, change), main)
                    .build();
        }
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        audioManager = getSystemService(AudioManager.class);

        ScrollView scroll = new ScrollView(this);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(16 * getResources().getDisplayMetrics().density);
        content.setPadding(padding, padding, padding, padding);
        scroll.addView(content);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            scroll.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return insets;
            });
        }

        TextView prompt = new TextView(this);
        prompt.setText("Check that EffeTune is playing through the test output. Choose the focus request for this trial.");
        content.addView(prompt);
        modes = new RadioGroup(this);
        modes.setOrientation(RadioGroup.VERTICAL);
        addMode("Temporary interruption", AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
        addMode("Temporary ducking", AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
        addMode("Permanent takeover", AudioManager.AUDIOFOCUS_GAIN);
        content.addView(modes);

        start = new Button(this);
        start.setText("Start 10-second tone");
        start.setEnabled(false);
        start.setOnClickListener(view -> startTrial());
        content.addView(start);
        modes.setOnCheckedChangeListener((group, selected) -> start.setEnabled(active == null && selected != View.NO_ID));

        status = new TextView(this);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        content.addView(status);
        setContentView(scroll);
    }

    private void addMode(String label, int gain) {
        RadioButton button = new RadioButton(this);
        button.setId(View.generateViewId());
        button.setText(label);
        button.setTag(gain);
        modes.addView(button);
    }

    private void startTrial() {
        View selected = modes.findViewById(modes.getCheckedRadioButtonId());
        if (selected == null || active != null || !hasWindowFocus()) return;

        Trial trial = new Trial((int) selected.getTag());
        active = trial;
        setControlsEnabled(false);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        try {
            prepareTrack(trial);
            log(trial, "request_audio_focus");
            int result = audioManager.requestAudioFocus(trial.request);
            trial.abandon = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
                    || result == AudioManager.AUDIOFOCUS_REQUEST_DELAYED;
            log(trial, "request_result result=" + resultName(result));
            if (result != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                finish(trial, "focus_denied", "Audio focus was unavailable. Keep this app in front and try again.");
                return;
            }

            trial.track.play();
            trial.playing = true;
            log(trial, "tone_started frequencyHz=" + TONE_HZ + " durationMs=" + DURATION_MS);
            reportRoute(trial);
            status.setText("Playing the 400 Hz test tone.");
            main.postDelayed(trial.timeout, DURATION_MS + 1_500);
        } catch (RuntimeException error) {
            logError(trial, "start_failed", error);
            finish(trial, "start_failed", "The test tone could not start. Check the Android media output and try again.");
        }
    }

    private void prepareTrack(Trial trial) {
        short[] period = new short[SAMPLE_RATE / TONE_HZ];
        for (int frame = 0; frame < period.length; frame++) {
            period[frame] = (short) Math.round(Short.MAX_VALUE * PEAK * Math.sin(2 * Math.PI * frame / period.length));
        }
        short[] tone = new short[TONE_FRAMES];
        for (int frame = 0; frame < tone.length; frame += period.length) {
            System.arraycopy(period, 0, tone, frame, period.length);
        }
        trial.track = new AudioTrack.Builder()
                .setAudioAttributes(MEDIA)
                .setAudioFormat(new AudioFormat.Builder()
                        .setSampleRate(SAMPLE_RATE)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build())
                .setBufferSizeInBytes(tone.length * Short.BYTES)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build();
        int written = trial.track.write(tone, 0, tone.length);
        if (written != tone.length) throw new IllegalStateException("AudioTrack write returned " + written);

        trial.track.setPlaybackPositionUpdateListener(new AudioTrack.OnPlaybackPositionUpdateListener() {
            @Override public void onMarkerReached(AudioTrack track) {
                finish(trial, "complete", "Test tone finished and audio focus was released.");
            }

            @Override public void onPeriodicNotification(AudioTrack track) {}
        }, main);
        int marker = trial.track.setNotificationMarkerPosition(TONE_FRAMES);
        if (marker != AudioTrack.SUCCESS) throw new IllegalStateException("AudioTrack marker returned " + marker);

        AudioRouting.OnRoutingChangedListener routeListener = router -> reportRoute(trial);
        trial.track.addOnRoutingChangedListener(routeListener, main);
    }

    private void reportRoute(Trial trial) {
        if (active != trial || !trial.playing) return;
        AudioDeviceInfo device = trial.track.getRoutedDevice();
        log(trial, device == null ? "route device=unknown"
                : "route deviceId=" + device.getId() + " type=" + device.getType());
    }

    private void focusChanged(Trial trial, int change) {
        if (active != trial) return;
        log(trial, "focus_change change=" + focusName(change));
        if (change < 0) finish(trial, "focus_interrupted", "Another app interrupted the test. Try this mode again.");
    }

    @Override protected void onPause() {
        if (active != null) finish(active, "activity_paused", "The test stopped when you left this screen. Try again.");
        super.onPause();
    }

    private void finish(Trial trial, String reason, String message) {
        if (active != trial) return;
        active = null;
        main.removeCallbacks(trial.timeout);
        boolean cleanupFailed = false;
        try {
            if (trial.playing) {
                trial.track.stop();
                log(trial, "tone_stopped reason=" + reason);
            }
        } catch (RuntimeException error) {
            logError(trial, "tone_stop_failed", error);
            cleanupFailed = true;
        }
        if (trial.abandon) {
            try {
                log(trial, "abandon_audio_focus");
                int result = audioManager.abandonAudioFocusRequest(trial.request);
                log(trial, "abandon_result result=" + resultName(result));
                if (result != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) cleanupFailed = true;
            } catch (RuntimeException error) {
                logError(trial, "abandon_failed", error);
                cleanupFailed = true;
            }
        }
        if (trial.track != null) {
            try {
                trial.track.release();
            } catch (RuntimeException error) {
                logError(trial, "track_release_failed", error);
                cleanupFailed = true;
            }
        }
        log(trial, "trial_finished reason=" + reason + " cleanup=" + (cleanupFailed ? "FAILED" : "OK"));
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        status.setText(cleanupFailed ? "Android could not finish the test cleanly. Reopen this app and try again." : message);
        setControlsEnabled(true);
    }

    private void setControlsEnabled(boolean enabled) {
        start.setEnabled(enabled);
        for (int i = 0; i < modes.getChildCount(); i++) modes.getChildAt(i).setEnabled(enabled);
    }

    private static String resultName(int result) {
        return switch (result) {
            case AudioManager.AUDIOFOCUS_REQUEST_GRANTED -> "GRANTED(" + result + ")";
            case AudioManager.AUDIOFOCUS_REQUEST_FAILED -> "FAILED(" + result + ")";
            case AudioManager.AUDIOFOCUS_REQUEST_DELAYED -> "DELAYED(" + result + ")";
            default -> "UNKNOWN(" + result + ")";
        };
    }

    private static String focusName(int focus) {
        return switch (focus) {
            case AudioManager.AUDIOFOCUS_GAIN -> "AUDIOFOCUS_GAIN";
            case AudioManager.AUDIOFOCUS_GAIN_TRANSIENT -> "AUDIOFOCUS_GAIN_TRANSIENT";
            case AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK -> "AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK";
            case AudioManager.AUDIOFOCUS_LOSS -> "AUDIOFOCUS_LOSS";
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> "AUDIOFOCUS_LOSS_TRANSIENT";
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> "AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK";
            default -> Integer.toString(focus);
        };
    }

    private static void log(Trial trial, String event) {
        Log.i(TAG, logMessage(trial, event));
    }

    private static void logError(Trial trial, String event, RuntimeException error) {
        Log.w(TAG, logMessage(trial, event), error);
    }

    private static String logMessage(Trial trial, String event) {
        return "elapsedRealtimeMs=" + SystemClock.elapsedRealtime() + " trial=" + trial.id
                + " mode=" + focusName(trial.mode) + " event=" + event;
    }
}
