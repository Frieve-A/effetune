package com.frieve.effetune;

import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRouting;
import android.media.AudioTrack;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/** Output only. The measurement page owns playback independently of the microphone and player. */
final class VibrationPlayback {
    private final AudioManager manager;
    private final Runnable interrupted;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService output = Executors.newSingleThreadExecutor();
    private volatile VibrationSignal current;

    VibrationPlayback(AudioManager manager, Runnable interrupted) {
        this.manager = manager;
        this.interrupted = interrupted;
    }

    void command(String name, JSONObject args, AudioService.Reply reply) {
        try {
            if (name.equals("vibration.play")) {
                VibrationSignal signal = new VibrationSignal(args);
                current = signal;
                output.execute(() -> play(signal, reply));
                return;
            }
            if (name.equals("vibration.stop")) stop(false);
            else if (name.equals("vibration.level") && current != null) current.setLevel(args.optDouble("levelDb"));
            else throw new IllegalArgumentException("Invalid playback operation");
            reply.complete(new JSONObject(), null);
        } catch (IllegalArgumentException error) {
            reply.complete(null, new AudioService.HostError("invalid", "Check the test tone settings and try again."));
        }
    }

    void stop(boolean notify) {
        if (current == null) return;
        current = null;
        if (notify) interrupted.run();
    }

    void close() {
        stop(false);
        output.shutdown();
    }

    private void play(VibrationSignal signal, AudioService.Reply reply) {
        AudioAttributes attributes = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build();
        AudioFocusRequest focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attributes).setWillPauseWhenDucked(true)
                .setOnAudioFocusChangeListener(change -> {
                    if (change < 0 && current == signal) stop(true);
                }, main).build();
        boolean focused = false, started = false;
        AudioTrack track = null;
        AtomicBoolean changed = new AtomicBoolean();
        AudioRouting.OnRoutingChangedListener listener = routing -> changed.set(true);
        try {
            if (current != signal) return;
            if (manager.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
                throw new IllegalStateException("Audio focus denied");
            focused = true;
            AudioFormat.Builder format = new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_FLOAT);
            if (signal.channels == 2) format.setChannelMask(AudioFormat.CHANNEL_OUT_STEREO);
            else format.setChannelIndexMask((1 << signal.channels) - 1);
            track = new AudioTrack.Builder().setAudioAttributes(attributes).setAudioFormat(format.build())
                    .setBufferSizeInBytes(4096 * signal.channels * Float.BYTES).build();
            if (signal.deviceId != 0) {
                AudioDeviceInfo selected = null;
                for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS))
                    if (device.getId() == signal.deviceId) selected = device;
                if (selected == null || !track.setPreferredDevice(selected))
                    throw new IllegalStateException("Requested device unavailable");
            }
            int rate = track.getSampleRate();
            signal.checkRate(rate);
            track.addOnRoutingChangedListener(listener, main);
            track.play();

            // A preferred device is only a hint. Feed silence until playback actually advances
            // on the requested route, then stop on any change, including a new default device.
            float[] block = new float[1024 * signal.channels];
            int offset = 0, route = 0;
            long deadline = SystemClock.elapsedRealtime() + 3000;
            while (current == signal) {
                if (SystemClock.elapsedRealtime() >= deadline) throw new IllegalStateException("Output stalled");
                if (route == 0 && track.getPlaybackHeadPosition() > 0) {
                    route = routedDevice(track, signal);
                    if (route != 0) offset = block.length;
                } else if (route != 0 && changed.getAndSet(false) && routedDevice(track, signal) != route) {
                    throw new IllegalStateException("Output route changed");
                }
                if (offset == block.length) {
                    if (route != 0) signal.fill(block, rate);
                    offset = 0;
                }
                int written = track.write(block, offset, block.length - offset, AudioTrack.WRITE_NON_BLOCKING);
                if (written < 0) throw new IllegalStateException("Audio write failed: " + written);
                offset += written;
                if (route != 0 && written > 0) {
                    deadline = SystemClock.elapsedRealtime() + 3000;
                    if (!started) {
                        started = true;
                        reply.complete(new JSONObject(), null);
                    }
                }
                if (offset < block.length) SystemClock.sleep(5);
            }
        } catch (RuntimeException error) {
            Log.w("EffeTuneAudio", "Vibration playback unavailable", error);
        } finally {
            if (track != null) {
                track.removeOnRoutingChangedListener(listener);
                if (track.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) track.pause();
                track.release();
            }
            if (focused) manager.abandonAudioFocusRequest(focus);
            boolean notify = started;
            main.post(() -> {
                if (current == signal) stop(notify);
                if (!notify) reply.complete(null, new AudioService.HostError("unavailable",
                        "Check your audio output device and try playing the test tones again."));
            });
        }
    }

    private static int routedDevice(AudioTrack track, VibrationSignal signal) {
        AudioDeviceInfo device;
        if (Build.VERSION.SDK_INT >= 36) {
            var routes = track.getRoutedDevices();
            device = routes.size() == 1 ? routes.get(0) : null;
        } else device = track.getRoutedDevice();
        if (device == null || !signal.accepts(device.getId(), AudioService.outputChannelCounts(device, true))) return 0;
        return device.getId();
    }
}
