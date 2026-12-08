package com.frieve.effetune;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.TreeMap;
import java.util.function.IntPredicate;

/** Retains the latest display data and bounded diagnostics while a WebView delivery is pending. */
final class TelemetryBatch {
    private static final int PACKET_HEADER = 40; // NativeEngine::telemetryPackets
    private static final int FRAME_HEADER = 16; // DSP telemetry ABI
    private static final int SFZ_SCRIPT = 33, SOUNDFONT_MIXER = 35;
    private static final int SCRIPT_QUEUE_LIMIT = 8; // Matches the SFZ engine's diagnostic queue.
    private static final long UINT32_MAX = 0xffffffffL;

    record Timing(long endFrame, long mixerEndFrame, long routeRevision, int stage) {}
    record Packet(Timing timing, byte[] data, long dropped) {}

    static List<Packet> read(byte[] data, IntPredicate knownTap) {
        var packets = new ArrayList<Packet>();
        if (data == null) return packets;
        ByteBuffer batch = view(data);
        for (int start = 0; data.length - start >= PACKET_HEADER;) {
            int bytes = batch.getInt(start + 24), end = start + PACKET_HEADER;
            if (bytes < 0 || bytes > data.length - end) break;
            end += bytes;
            if (bytes > 0 && validFrames(batch, start + PACKET_HEADER, end, knownTap)) {
                int stage = batch.getInt(start + 32);
                Timing timing = new Timing(batch.getLong(start), batch.getLong(start + 8), batch.getLong(start + 16),
                        stage >= 0 && stage < 4 ? stage : 0);
                packets.add(new Packet(timing, Arrays.copyOfRange(data, start + PACKET_HEADER, end),
                        Integer.toUnsignedLong(batch.getInt(start + 28))));
            }
            start = end;
        }
        return packets;
    }

    private static boolean validFrames(ByteBuffer bytes, int start, int end, IntPredicate knownTap) {
        for (int offset = start; offset < end;) {
            if (end - offset < FRAME_HEADER || !knownTap.test(bytes.getInt(offset + 4))) return false;
            int length = frameLength(bytes, offset);
            if (length > end - offset) return false;
            offset += length;
        }
        return true;
    }

    private static int frameLength(ByteBuffer bytes, int offset) {
        return (FRAME_HEADER + Short.toUnsignedInt(bytes.getShort(offset + 12)) + 3) & ~3;
    }

    private static ByteBuffer view(byte[] bytes) { return ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN); }

    private record Stream(int tap, int type, int stage) {}
    private record Frame(Timing timing, long packetIndex, byte[] data) {}
    private static final class ScriptMessages {
        final List<Frame> frames = new ArrayList<>();
        long omitted;
    }
    private static final class Group {
        final Timing timing;
        final ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        Group(Timing timing) { this.timing = timing; }
    }

    private final LinkedHashMap<Stream, Frame> latest = new LinkedHashMap<>();
    private final HashMap<Stream, ScriptMessages> scripts = new HashMap<>();
    private long routeRevision, packetIndex, dropped;

    boolean isEmpty() { return latest.isEmpty() && scripts.isEmpty(); }

    void clear() {
        latest.clear();
        scripts.clear();
        packetIndex = dropped = 0;
    }

    void retain(List<Packet> packets, IntPredicate knownTap) {
        latest.keySet().removeIf(stream -> !knownTap.test(stream.tap));
        scripts.keySet().removeIf(stream -> !knownTap.test(stream.tap));
        for (Packet packet : packets) {
            Timing timing = packet.timing;
            if (timing.routeRevision != routeRevision) {
                clear();
                routeRevision = timing.routeRevision;
            }
            dropped = Math.min(UINT32_MAX, dropped + packet.dropped);
            long index = ++packetIndex;
            ByteBuffer bytes = view(packet.data);
            for (int offset = 0; offset < packet.data.length;) {
                int length = frameLength(bytes, offset);
                int type = Short.toUnsignedInt(bytes.getShort(offset)), version = Short.toUnsignedInt(bytes.getShort(offset + 2));
                int payload = Short.toUnsignedInt(bytes.getShort(offset + 12));
                Stream stream = new Stream(bytes.getInt(offset + 4), type, timing.stage);
                if (type == SFZ_SCRIPT) {
                    if (version == 1 && payload >= 8) {
                        ScriptMessages messages = scripts.computeIfAbsent(stream, tap -> new ScriptMessages());
                        if (messages.frames.size() < SCRIPT_QUEUE_LIMIT)
                            messages.frames.add(new Frame(timing, index, Arrays.copyOfRange(packet.data, offset, offset + length)));
                        else messages.omitted = Math.min(UINT32_MAX,
                                messages.omitted + 1 + Integer.toUnsignedLong(bytes.getInt(offset + FRAME_HEADER)));
                    }
                } else {
                    byte[] copy = Arrays.copyOfRange(packet.data, offset, offset + length);
                    Frame previous = latest.remove(stream);
                    if (type == SOUNDFONT_MIXER && version == 3 && payload == 588 && previous != null &&
                            previous.data.length == FRAME_HEADER + 588 && view(previous.data).getShort(2) == 3) {
                        ByteBuffer counts = view(copy), prior = view(previous.data);
                        addMixerCount(counts, prior, FRAME_HEADER + 4);
                        addMixerCount(counts, prior, FRAME_HEADER + 6);
                    }
                    latest.put(stream, new Frame(timing, index, copy));
                }
                offset += length;
            }
        }
    }

    private static void addMixerCount(ByteBuffer next, ByteBuffer prior, int offset) {
        int sum = Short.toUnsignedInt(next.getShort(offset)) + Short.toUnsignedInt(prior.getShort(offset));
        next.putShort(offset, (short) Math.min(0xffff, sum));
    }

    List<Packet> drain() {
        var groups = new TreeMap<Long, Group>();
        for (Frame frame : latest.values()) add(groups, frame);
        for (ScriptMessages messages : scripts.values()) {
            Frame last = messages.frames.get(messages.frames.size() - 1);
            ByteBuffer bytes = view(last.data);
            bytes.putInt(FRAME_HEADER, (int) Math.min(UINT32_MAX,
                    messages.omitted + Integer.toUnsignedLong(bytes.getInt(FRAME_HEADER))));
            for (Frame frame : messages.frames) add(groups, frame);
        }
        var packets = new ArrayList<Packet>();
        for (Group group : groups.values()) {
            packets.add(new Packet(group.timing, group.bytes.toByteArray(), dropped));
            dropped = 0;
        }
        clear();
        return packets;
    }

    private static void add(TreeMap<Long, Group> groups, Frame frame) {
        // Each output packet is a subset of a native packet and retains its capture metadata.
        Group group = groups.computeIfAbsent(frame.packetIndex, index -> new Group(frame.timing));
        group.bytes.write(frame.data, 0, frame.data.length);
    }
}
