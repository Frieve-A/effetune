package com.frieve.effetune;

import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.util.Log;
import org.json.JSONArray;

final class MotionCapture implements SensorEventListener {
    private final SensorManager manager;
    private MotionSamples samples;

    MotionCapture(SensorManager manager) {
        this.manager = manager;
    }

    boolean start() {
        stop();
        Sensor sensor = manager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        if (sensor == null) return false;
        try {
            if (!manager.registerListener(this, sensor, SensorManager.SENSOR_DELAY_FASTEST)) return false;
        } catch (SecurityException error) {
            Log.w("EffeTune", "Cannot access the accelerometer", error);
            return false;
        }
        samples = new MotionSamples();
        return true;
    }

    @Override public void onSensorChanged(SensorEvent event) {
        if (samples != null && !samples.add(event.timestamp, event.values[0], event.values[1], event.values[2])) {
            // Fail the next read instead of silently dropping part of the recording.
            stop();
        }
    }

    @Override public void onAccuracyChanged(Sensor sensor, int accuracy) {}

    JSONArray read() {
        return samples == null ? null : new JSONArray(samples.drain());
    }

    void stop() {
        if (samples != null) manager.unregisterListener(this);
        samples = null;
    }
}
