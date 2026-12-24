import { TelemetryFrameType } from '../audio/telemetry-hub.js';

// Staff steps count letters from middle C. Two steps make one line spacing.
const SHARPS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
const newer = (a, b) => ((a - b) | 0) > 0;
const clamp = value => Math.max(0, Math.min(1, value));
const REVISION_HOPS = 8;
const WITHDRAW_MS = 80;
const HISTORY_SECONDS = 10;
const SIGNATURE_ADVANCE = 1.1;
const FADE_MS = 240;
const CLIP_MS = 120;
const ease = t => t * t * (3 - 2 * t);
const LETTERS = 'CDEFGAB';
const ALTERATIONS = ['♭♭', '♭', '', '#', '𝄪'];

// Use the same enharmonic keys as Key and Chord. The minor leading tone
// belongs on the letter below the tonic, e.g. F double sharp in G# minor.
export function staffNotation(key) {
    if (!Number.isInteger(key) || key < 0 || key >= 24) return null;
    const Note = window.NoteSpectrogramPlugin;
    const count = Note.keySignature(key);
    const sign = count < 0 ? '♭' : '#';
    const steps = (count < 0 ? [6, 9, 5, 8, 4, 7, 3] : [10, 7, 11, 8, 5, 9, 6]).slice(0, Math.abs(count));
    const names = [...Note.noteNamesForKey(key)];
    const altered = new Set(steps.map(step => LETTERS[step % 7]));
    const signatureFor = letter => altered.has(letter) ? sign : '';
    if (key >= 12) {
        const root = key % 12;
        const letter = LETTERS[(LETTERS.indexOf(names[root][0]) + 6) % 7];
        const raised = ALTERATIONS.indexOf(signatureFor(letter)) + 1;
        names[(root + 11) % 12] = letter + ALTERATIONS[raised];
    }
    const signs = names.map(name => {
        const expected = signatureFor(name[0]);
        const actual = name.slice(1);
        return actual === expected ? '' : actual || '♮';
    });
    const glyphWidth = sign === '#' ? 1 : .9;
    const width = steps.length ? glyphWidth + (steps.length - 1) * SIGNATURE_ADVANCE + .6 : 0;
    return { steps, sign, names, signs, glyphWidth, width };
}

function staffStep(pitch, name) {
    const natural = pitch - (ALTERATIONS.indexOf(name.slice(1)) - 2);
    return 7 * (Math.floor(natural / 12) - 5) + LETTERS.indexOf(name[0]);
}

// Pick local maxima across semitone boundaries, so a single broad peak does
// not light both keys. Two distinct peaks a semitone apart can both survive.
function peaks(levels, volumes, threshold) {
    const result = new Map();
    for (let i = 0; i < levels.length; i++) {
        const value = levels[i];
        if (value < threshold || value <= levels[i - 1] || value < levels[i + 1]) continue;
        const pitch = 21 + Math.floor(i / 5);
        if (!result.has(pitch) || value > result.get(pitch).value) {
            result.set(pitch, { value, volume: volumes[i] });
        }
    }
    return result;
}

// Only the last eight hops are replayed. Older runs remain in place even
// while a sustained note's end is still provisional.
function appendFrame(runs, active, frame, hop) {
    for (const [pitch, peak] of frame.peaks) {
        let run = active.get(pitch);
        const gap = run ? frame.time - run.end : Infinity;
        if (gap > hop * 2.1 || (gap > hop * .5 && peak.volume > run.lastVolume + 8)) {
            run = { pitch, start: frame.time, key: frame.key, level: 0 };
            runs.push(run);
            active.set(pitch, run);
        }
        run.end = frame.time + hop;
        run.lastVolume = peak.volume;
        run.level = Math.max(run.level, window.NoteSpectrogramPlugin.normalizedLevel(peak.volume, frame.reference));
    }
}

export class LiveStaffDisplay {
    initializeDisplayState() {
        this.clearHistory();
    }

    clearHistory() {
        this.source = null;
        this.generation = null;
        this.lastIndex = null;
        this.signature = null;
        this.keyIndex = null;
        this.clearChords();
        this.key = null;
        this.levelReference = -Infinity;
        this.levelReferenceHold = 0;
        this.pending = [];
        this.pitchFrames = [];
        this.committed = [];
        this.active = new Map();
        this.visible = new Map();
        this.midiSnapshot = null;
        this.latestFrameTimeSeconds = 0;
        this.latestHopSeconds = 0;
        this.scrollTime = null;
        this.scrollWallTime = null;
        this.scrollAnchorPending = true;
        this.lastDraw = null;
    }

    setParameters(changed) {
        if (changed.spelling !== undefined) this.signature = null;
        if (changed.chordLane !== undefined) this.clearChords();
        this.params = { ...this.params, ...changed };
        this.mn = this.params.mn;
        this.mx = this.params.mx;
        // Range edits filter the existing runs during preview. The incoming
        // source identity resets history if the detector changes on commit.
        if (changed.th !== undefined) {
            for (const frame of this.pending) frame.peaks = peaks(frame.levels, frame.volumes, this.params.th);
        }
    }

    clearChords() {
        this.chordHistory = null;
        this.chords = [];
        this.chordBase = 0;
        this.chordDrawnRuns = null;
        this.chordHistoryFades = null;
        this.chordRevisedColumns = new Set();
    }

    handleMidiSnapshot(snapshot) {
        if (this.midiSnapshot && snapshot.position < this.midiSnapshot.position) this.clearChords();
        this.midiSnapshot = snapshot;
    }

    handleTelemetry(frame) {
        const Note = window.NoteSpectrogramPlugin;
        if (frame.frameType === TelemetryFrameType.TAP_NOTE_REVISION) {
            if (this.midiSnapshot) return;
            const record = this.pending.at(-2);
            const levels = Note.oneHopLevels(frame, this.source, this.generation, this.lastIndex, record);
            if (levels) {
                record.levels = levels;
                record.peaks = peaks(levels, record.volumes, this.params.th);
            }
            return;
        }
        if (frame.frameType === 32) {
            const chord = Note.prototype.parseChordKeyTelemetryFrame(frame);
            if (chord && frame.source === this.source && chord.generation === this.generation &&
                (this.keyIndex === null || newer(chord.frameIndex, this.keyIndex))) {
                this.keyIndex = chord.frameIndex;
                this.key = chord.localKey;
                if (this.params.chordLane && chord.confirmed) {
                    const offset = this.midiSnapshot ? 0 : (chord.frameIndex - this.lastIndex) | 0;
                    const time = this.midiSnapshot?.position ?? this.latestFrameTimeSeconds + offset * chord.hopSeconds;
                    const history = this.chordHistory ??= new Note.ChordHistory();
                    history.push(chord);
                    const frames = this.chords;
                    const last = frames.at(-1);
                    if (last && time === last.time) {
                        frames.pop();
                        if (last.name !== chord.immediate.name) this.chordRevisedColumns.add(this.chordBase + frames.length);
                    } else if (last && ((chord.frameIndex - last.frameIndex) >>> 0) !== 1) {
                        frames.push({ time: last.time + chord.hopSeconds, name: null });
                    }
                    frames.push({ time, frameIndex: chord.frameIndex, name: chord.immediate.name });
                    for (let i = frames.length - 2; i >= 0; i--) {
                        const frame = frames[i];
                        if (frame.name === null) break;
                        const age = (chord.frameIndex - frame.frameIndex) >>> 0;
                        if (age >= history.revisionLength) break;
                        const name = history.nameAt(age, frame.name);
                        if (name !== frame.name) {
                            this.chordRevisedColumns.add(this.chordBase + i);
                            frame.name = name;
                        }
                    }
                    while (frames.length > 1 && frames[1].time < time - HISTORY_SECONDS) {
                        frames.shift();
                        this.chordRevisedColumns.delete(this.chordBase++);
                    }
                }
            }
            return;
        }
        const snapshot = Note.prototype.parseTelemetryFrame(frame);
        if (!snapshot) return;
        const { frameIndex, generation, hopSeconds, levels, volumeLevels, revisions } = snapshot;
        if (frame.source !== this.source || this.generation === null || newer(generation, this.generation)) {
            const midi = this.midiSnapshot;
            this.clearHistory();
            this.midiSnapshot = midi;
            this.source = frame.source;
            this.generation = generation;
        }
        if (generation !== this.generation || (this.lastIndex !== null && !newer(frameIndex, this.lastIndex))) return;
        if (this.midiSnapshot) return;
        const elapsed = (this.lastIndex === null ? 1 : (frameIndex - this.lastIndex) >>> 0) * hopSeconds;
        // Use the Notes display clock on the same hop timeline as the runs.
        // A late delivery must not restart the interpolation at zero.
        this.latestFrameTimeSeconds += elapsed;
        this.latestHopSeconds = hopSeconds;
        this.lastIndex = frameIndex;
        Note.prototype.updateScrollTime.call(this, this.latestFrameTimeSeconds);
        // Revisions replace detection levels only. Keep the original cent
        // estimates by time, including for pitches restored by a revision.
        if (snapshot.pitchCents) {
            this.pitchFrames.push({ time: this.latestFrameTimeSeconds, cents: snapshot.pitchCents });
            while (this.pitchFrames[0].time < this.latestFrameTimeSeconds - HISTORY_SECONDS) this.pitchFrames.shift();
        }
        const current = peaks(levels, volumeLevels, this.params.th);
        let max = -Infinity;
        for (const peak of current.values()) max = Math.max(max, peak.volume);
        Note.updateLevelReference(this, max, elapsed);
        this.pending.push({ frameIndex, time: this.latestFrameTimeSeconds, peaks: current, levels, volumes: volumeLevels,
            reference: this.levelReference, key: this.key });
        for (const { age, levels: revised } of revisions) {
            const record = this.pending.find(entry => entry.frameIndex === ((frameIndex - age) >>> 0));
            if (record) {
                record.levels = revised;
                record.peaks = peaks(revised, record.volumes, this.params.th);
            }
        }
        while (((frameIndex - this.pending[0].frameIndex) >>> 0) >= REVISION_HOPS) {
            appendFrame(this.committed, this.active, this.pending.shift(), hopSeconds);
        }
        this.committed = this.committed.filter(run => run.end >= this.latestFrameTimeSeconds - HISTORY_SECONDS);
        for (const [pitch, run] of this.active) {
            if (run.end < this.pending[0].time - 2.1 * hopSeconds) this.active.delete(pitch);
        }
    }

    audioRuns() {
        const active = new Map(), runs = [];
        for (const [pitch, run] of this.active) active.set(pitch, { ...run });
        for (const run of this.committed) runs.push(this.active.get(run.pitch) === run ? active.get(run.pitch) : run);
        for (const frame of this.pending) appendFrame(runs, active, frame, this.latestHopSeconds);
        return runs;
    }

    // Keep a withdrawn onset briefly at its original pitch. Crossfading two
    // fixed positions avoids implying a slide between corrected pitches.
    notesAt(now, ms, span = this.params.ts) {
        const midi = this.midiSnapshot;
        const notes = [];
        if (midi) {
            for (const list of [midi.history, midi.notes]) {
                for (const note of list) {
                    const pitch = Math.round(note.pitch);
                    if (pitch < this.mn || pitch > this.mx || note.start > now || note.end < now - span) continue;
                    notes.push({ pitch, start: note.start, end: note.end ?? now, channel: note.channel, key: this.key,
                        level: note.velocity / 127, alpha: 1 });
                }
            }
            return notes.sort((a, b) => a.start - b.start);
        }
        const blend = clamp((ms - (this.lastDraw ?? ms - 16)) / 65);
        this.lastDraw = ms;
        const next = new Map();
        for (const run of this.audioRuns()) {
            const age = now - run.start;
            if (age < 0 || run.end < now - span || run.pitch < this.mn || run.pitch > this.mx) continue;
            const id = run.pitch + '/' + run.start;
            const prior = this.visible.get(id);
            const target = .32 + .68 * clamp(age / (this.latestHopSeconds * REVISION_HOPS));
            const alpha = prior ? prior.alpha + (target - prior.alpha) * blend : .32;
            const end = prior && run.end < prior.end ? prior.end + blend * (run.end - prior.end) : run.end;
            next.set(id, { ...run, end, alpha });
        }
        for (const [id, note] of this.visible) {
            if (next.has(id) || note.end < now - span) continue;
            // Fade from the last displayed opacity. Subtracting a fixed amount
            // per second makes the faintest candidates vanish in a single frame.
            const withdrawal = note.withdrawal ?? { since: ms, alpha: note.alpha };
            const progress = clamp((ms - withdrawal.since) / WITHDRAW_MS);
            if (progress < 1) {
                next.set(id, { ...note, withdrawal, alpha: withdrawal.alpha * (1 - ease(progress)) });
            }
        }
        this.visible = next;
        return [...next.values()];
    }

    // Keep the visible blend when detection changes again mid-transition.
    // Make room before adding symbols and reclaim it only after removal.
    signatureAt(ms) {
        const key = this.params.spelling === 'signature' && this.key < 24 ? this.key : null;
        const previous = this.signature;
        if (previous?.key === key && previous.settled) return previous;
        if (!previous || previous.key !== key) {
            const notation = staffNotation(key);
            const target = notation?.width ?? 0;
            const from = previous?.width ?? target;
            const layers = previous ? previous.layers.filter(layer => layer.alpha > 0)
                .map(layer => ({ ...layer, start: layer.alpha })) : [];
            if (!layers.some(layer => layer.key === key)) {
                layers.push({ key, notation, start: previous ? 0 : 1 });
            }
            this.signature = { key, layers, from, target, since: ms };
        }
        const state = this.signature;
        const elapsed = ms - state.since;
        const fade = ease(clamp((elapsed - (state.target > state.from ? CLIP_MS : 0)) / FADE_MS));
        const slide = ease(clamp((elapsed - (state.target < state.from ? FADE_MS : 0)) / CLIP_MS));
        state.width = state.from + (state.target - state.from) * slide;
        for (const layer of state.layers) {
            layer.alpha = layer.start * (1 - fade) + (layer.key === key ? fade : 0);
        }
        if (fade === 1 && state.layers.length > 1) state.layers = state.layers.filter(layer => layer.key === key);

        // A symbol shared by both keys is drawn once, at full opacity.
        const symbols = new Map();
        for (const { notation, alpha } of state.layers) {
            if (!notation || !alpha) continue;
            notation.steps.forEach((step, i) => {
                const id = notation.sign + i;
                const x = notation.glyphWidth / 2 + i * SIGNATURE_ADVANCE;
                symbols.set(id, { step, x, sign: notation.sign, alpha: (symbols.get(id)?.alpha ?? 0) + alpha });
            });
        }
        state.settled = fade === 1 && slide === 1;
        state.symbols = symbols;
        return state;
    }

    drawGraph(ms) {
        const ctx = this.ctx, { width, height } = this.canvas;
        ctx.clearRect(0, 0, width, height);
        if (!width || !height) return;
        const now = this.midiSnapshot?.position ?? (this.scrollTime === null ? 0 :
            window.NoteSpectrogramPlugin.prototype.getDisplayTime.call(this, ms));
        this.scrollAnchorPending = false;
        const { staff, spelling, ts, staffOpacity, playhead } = this.params;
        const grand = staff === 'grand' || staff === 'continuous';
        // In continuous mode E4 and A3 are two spaces apart, with middle C
        // on the shared ledger line and no extra gap between B3 and C4.
        const row = step => (staff === 'grand' ? (step < 0 ? 1 : -1) : 0) - step / 2;
        const top = Math.min(staff === 'bass' ? -1 : row(13), row(staffStep(this.mx, FLATS[this.mx % 12])) - 1);
        const bottom = Math.max(staff === 'treble' ? 2 : row(-12), row(staffStep(this.mn, SHARPS[this.mn % 12])) + 1);
        const signature = this.signatureAt(ms);
        const laneHeight = this.params.chordLane ? Math.min(height * .13, width * .1) : 0;
        const unit = Math.min((height - laneHeight) / (bottom - top), width / 18);
        const y = step => (height + laneHeight) / 2 + (row(step) - (top + bottom) / 2) * unit;
        // Leave staff lines visible before the clef. Allow one displaced
        // notehead and its ledger to fit beyond the playhead.
        const clefX = 3.25;
        const origin = unit * (clefX + 2.1);
        const left = origin + unit * signature.width;
        const right = width - unit * (1.22 * this.params.headSize / 100 + 1.06);
        // A displaced head and its ledger can extend four spaces past the
        // onset. Keep them until fully clipped, within the shared MIDI history.
        const overhang = 4 * unit;
        // Key changes mask history without rescaling either axis.
        const span = right - origin;
        const speed = Math.max(span / ts, (span + overhang) / HISTORY_SECONDS);
        const notes = this.notesAt(now, ms, (span + overhang) / speed);
        const placed = blendNotes(notes, spelling, speed, unit, this.params.headSize / 100, signature.layers);
        for (const [i, note] of placed.entries()) {
            // A withdrawn head keeps its own lane and accidental instead of
            // colliding with the correction as if both pitches were played.
            if (!this.midiSnapshot && i < notes.length && !notes[i].withdrawal) {
                notes[i].placement = note;
            }
            note.x = right + (note.start - now) * speed;
            note.head = note.x + note.shift * unit;
        }
        // Draw marks on the signal alone so they inherit its opacity. With
        // effects the host captures the staff before drawing the signal.
        const drawStaff = () => {
            const theme = this.displayOptions.themePalette;
            ctx.save();
            if (placed.length && !this.displayOptions.separateAnnotations) ctx.globalCompositeOperation = 'destination-over';
            ctx.fillStyle = ctx.strokeStyle = theme.get('text-primary');
            if (laneHeight) drawChords(ctx, this, ms, now, speed, left, right, width, laneHeight,
                this.displayOptions.orientChordText);
            ctx.lineWidth = Math.max(.75, unit * .048);
            for (const treble of [true, false]) {
                if (!grand && treble !== (staff === 'treble')) continue;
                const center = treble ? 6 : -6;
                ctx.globalAlpha = staffOpacity / 100;
                ctx.beginPath();
                for (let i = -4; i <= 4; i += 2) {
                    ctx.moveTo(.25 * unit, y(center + i));
                    ctx.lineTo(width - .25 * unit, y(center + i));
                }
                ctx.stroke();
                ctx.globalAlpha = 1;
                drawClef(ctx, treble, clefX * unit, y(treble ? 4 : -4), unit);
                for (const symbol of signature.symbols.values()) {
                    ctx.save();
                    ctx.globalAlpha = clamp(symbol.alpha);
                    ctx.translate(origin + symbol.x * unit, y(symbol.step - (treble ? 0 : 14)));
                    ctx.scale(unit, unit);
                    drawAccidental(ctx, symbol.sign);
                    ctx.restore();
                }
            }
            if (playhead) {
                ctx.globalAlpha = .45;
                ctx.fillRect(right, laneHeight + .5 * unit, Math.max(1, .07 * unit), height - laneHeight - unit);
            }
            // Ledger lines belong to the staff, outside the palette and signal effects.
            ctx.beginPath();
            ctx.rect(left, laneHeight, width - left, height - laneHeight);
            ctx.clip();
            for (const note of placed) {
                if (note.head + .81 * unit <= left) continue;
                const high = (grand && note.step < 0) || staff === 'bass' ? -2 : 10;
                const edge = Math.max(high - 8, Math.min(note.step, high));
                const spaces = (note.step - edge) / 2;
                if (Math.abs(spaces) < 1) continue;
                ctx.globalAlpha = staffOpacity / 100 * clamp(note.alpha);
                ctx.beginPath();
                for (let i = 1; i <= Math.abs(spaces); i++) {
                    const line = y(edge) - Math.sign(spaces) * i * unit;
                    ctx.moveTo(note.head - .81 * unit, line);
                    ctx.lineTo(note.head + .81 * unit, line);
                }
                ctx.stroke();
            }
            ctx.restore();
        };
        if (!placed.length) return drawStaff();
        if (this.displayOptions.separateAnnotations) drawStaff();
        this.displayOptions.drawSignal(ctx, target => {
            target.save();
            target.beginPath();
            target.rect(left, laneHeight, width - left, height - laneHeight);
            target.clip();
            target.lineCap = target.lineJoin = 'round';
            for (const note of placed) {
                const { x, head } = note;
                const end = right + Math.min(0, note.end - now) * speed;
                const rgb = this.displayOptions.noteColor(note.pitch, note.level, note.channel);
                target.fillStyle = target.strokeStyle = `rgb(${rgb.join(',')})`;
                target.globalAlpha = clamp(note.alpha);
                const cy = y(note.step);
                const lineY = cy + note.lane * unit;
                if (this.params.trailWidth && end > x) {
                    const thickness = unit * .15 * this.params.trailWidth / 100 *
                        (this.params.vl ? .35 + .85 * note.level : 1);
                    target.lineWidth = thickness;
                    target.beginPath();
                    if (this.params.pitchContour && !this.midiSnapshot) {
                        drawContour(target, this.pitchFrames, note, lineY, unit, speed, left, end);
                    } else {
                        target.moveTo(x, lineY);
                        target.lineTo(end, lineY);
                    }
                    target.stroke();
                }
                if (head < left - unit) continue;
                drawHead(target, note, head, cy, unit, rgb);
            }
            target.restore();
        });
        if (!this.displayOptions.separateAnnotations) drawStaff();
    }
}

// Follow the onset, keeping the current chord readable through long holds.
// Newer labels take priority when changes are too close for both names.
function drawChords(ctx, display, ms, now, speed, left, right, width, height, orient) {
    const { chords, key, chordBase } = display;
    ctx.save();
    ctx.font = `600 ${height * .62}px "EffeTune Flat Sign", sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const gap = height * .2;
    const Note = window.NoteSpectrogramPlugin;
    const label = name => {
        const text = Note.chordName(name, key);
        return { text, size: Math.min(ctx.measureText(text).width, width - left - gap) };
    };
    const spans = [];
    let count = chords.length;
    while (count && chords[count - 1].time > now) count--;
    let first = 0;
    while (first + 1 < count && chords[first + 1].time <= now + (left - right) / speed) first++;
    for (let begin = first; begin < count;) {
        const { name } = chords[begin];
        let end = begin + 1;
        while (end < count && chords[end].name === name) end++;
        if (name) {
            const { text, size } = label(name);
            const duration = (end === count ? now : chords[end].time) - chords[begin].time;
            spans.push({ name, begin, end, text, size, fits: duration * speed >= size + gap, live: end === count });
        }
        begin = end;
    }
    const runs = Note.ChordHistory.resolve(spans, i => chords[i].name);
    const position = (begin, size) => Math.max(left, Math.min(
        right + (chords[begin].time - now) * speed, width - gap - size));
    const paint = (text, x, size, opacity) => {
        ctx.save();
        ctx.globalAlpha *= opacity;
        if (orient) orient(ctx, x, height / 2);
        ctx.fillText(text, x, height / 2, size);
        ctx.restore();
    };
    Note.ChordHistory.fadeRevisions(display, runs, chordBase, count, ms, (name, begin, end, alpha) => {
        const { text, size } = label(name);
        paint(text, position(begin, size), size, alpha);
    });
    const drawn = [];
    let limit = width - gap;
    for (let i = runs.length - 1; i >= 0; i--) {
        const { begin, end, name, text, size } = runs[i];
        const x = position(begin, size);
        if (x <= limit - size) {
            const opacity = x === left && limit < width - gap
                ? clamp((limit - x - size) / (.15 * speed)) : 1;
            paint(text, x, size, opacity);
            drawn.push({ begin: chordBase + begin, end: chordBase + end, name, opacity });
            limit = x - gap;
        }
        if (x <= left) break;
    }
    display.chordDrawnRuns = drawn;
    ctx.restore();
}

// A semitone of deviation spans one staff step, regardless of spelling.
// Trace backwards so long-held notes need only the visible history.
function drawContour(ctx, frames, note, lineY, unit, speed, left, end) {
    let started = false;
    for (let i = frames.length - 1; i >= 0; i--) {
        const { time, cents } = frames[i];
        if (time >= note.end) continue;
        if (time < note.start) break;
        const x = note.x + (time - note.start) * speed;
        if (x > end) continue;
        const y = lineY - cents[note.pitch - 21] * unit / 200;
        if (!started) ctx.moveTo(end, y);
        ctx.lineTo(x, y);
        started = true;
        if (x < left - unit) return;
    }
    if (!started) {
        ctx.moveTo(end, lineY);
        ctx.lineTo(note.x, lineY);
    }
}

// Keep identical heads solid while their accidentals fade. A respelled
// pitch on another staff step crossfades without implying a pitch slide.
function blendNotes(notes, spelling, speed, unit, size, layers) {
    if (layers.length === 1) return placeNotes(notes, spelling, speed, unit, size, layers[0].notation);
    const placed = [];
    for (const { notation, alpha } of layers) {
        if (!alpha) continue;
        const positions = placeNotes(notes, spelling, speed, unit, size, notation);
        for (const [i, note] of positions.entries()) {
            const prior = placed[i];
            if (prior && prior.step === note.step && prior.shift === note.shift) {
                prior.alpha += note.alpha * alpha;
                if (note.sign) {
                    prior.sign = note.sign;
                    prior.inside = note.inside;
                    prior.signAlpha += note.alpha * alpha;
                }
            } else {
                note.alpha *= alpha;
                note.signAlpha = note.sign ? note.alpha : 0;
                placed.push(note);
            }
        }
    }
    return placed;
}

// Reserve a second column for seconds. An accidental inside a crowded
// head stays attached to its own pitch, including simultaneous F and F#.
function placeNotes(notes, spelling, speed, unit, size, notation) {
    const last = new Map(), result = [];
    for (const note of notes) {
        if (note.withdrawal && note.placement) {
            result.push({ ...note.placement, alpha: note.alpha, signAlpha: undefined });
            continue;
        }
        const { pitch, start } = note;
        const names = notation ? notation.names : spelling === 'flat' ? FLATS : spelling === 'sharp' || spelling === 'signature' ? SHARPS :
            window.NoteSpectrogramPlugin?.noteNamesForKey?.(note.key) ?? SHARPS;
        let name = names[pitch % 12];
        let step = staffStep(pitch, name);
        if (spelling === 'auto' && name[1] && last.get(step)?.end >= start) {
            const other = (name[1] === '#' ? FLATS : SHARPS)[pitch % 12];
            const alternative = staffStep(pitch, other);
            if (other[1] && !(last.get(alternative)?.end >= start)) {
                name = other;
                step = alternative;
            }
        }
        const prior = last.get(step);
        const sign = notation ? notation.signs[pitch % 12] :
            name[1] || (prior?.sign && prior.pitch !== pitch && start - prior.end < .6 ? '♮' : '');
        const placed = { ...note, step, sign, size, shift: 0, lane: 0 };
        if (prior && prior.end >= start && prior.pitch !== pitch) {
            placed.lane = pitch > prior.pitch ? -.18 : .18;
            prior.lane = -placed.lane;
            if (!notation) {
                prior.sign ||= '♮';
                placed.sign ||= '♮';
            }
        }
        for (const other of [last.get(step - 1), prior, last.get(step + 1)]) {
            if (!other) continue;
            const dx = (start - other.start) * speed / unit - other.shift;
            if (Math.abs(dx) < 1.2 * size) {
                if (other.pitch === pitch) {
                    other.size = placed.size = Math.min(size, Math.max(.25, Math.abs(dx) * .78));
                } else if (Math.abs(dx + placed.shift) < 1.12 * size) {
                    placed.shift = 1.22 * size - dx;
                }
            }
        }
        // A normal accidental sits to the left. Only tuck it inside when
        // the preceding head, a sustained line, or another sign needs that space.
        if (placed.sign) {
            placed.inside = Boolean(placed.shift || placed.lane);
            const reach = unit * placed.size;
            for (let i = step - 3; i <= step + 3; i++) {
                const other = last.get(i);
                if (other && ((start - other.start) * speed < 2.4 * reach || (start - other.end) * speed < 1.8 * reach)) {
                    placed.inside = true;
                    if (other.sign && Math.abs(start - other.start) * speed < unit) other.inside = true;
                }
            }
        }
        result.push(placed);
        last.set(step, placed);
    }
    return result;
}

function drawHead(ctx, note, x, y, unit, rgb) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(unit, unit);
    ctx.lineWidth = .07;
    if (note.shift) {
        ctx.beginPath();
        ctx.moveTo(-note.shift, -.28);
        ctx.lineTo(-note.shift, .28);
        ctx.stroke();
    }
    ctx.scale(note.size, note.size);
    ctx.beginPath();
    ctx.ellipse(0, 0, .59, .42, -.36, 0, Math.PI * 2);
    ctx.fill();
    if (note.sign) {
        if (note.inside) {
            ctx.fillStyle = contrastInk(rgb);
            ctx.globalCompositeOperation = 'source-atop';
            ctx.globalAlpha = note.alpha > 0 ? clamp((note.signAlpha ?? note.alpha) / note.alpha) : 0;
            if (note.sign === '♭') ctx.translate(0, .12);
            if (note.sign === '𝄪') ctx.scale(.57, .57);
            else ctx.scale(.43, .3);
        } else {
            if (note.signAlpha !== undefined) ctx.globalAlpha = clamp(note.signAlpha);
            ctx.translate(-1.32, 0);
            ctx.scale(.9, .9);
        }
        drawAccidental(ctx, note.sign);
    }
    ctx.restore();
}

function contrastInk(rgb) {
    return rgb[0] * .3 + rgb[1] * .59 + rgb[2] * .11 > 135 ? 'black' : 'white';
}

// Original filled outlines in hundredths of a staff space. The pitch
// anchor runs between the sharp's beams and through the flat's counter.
const ACCIDENTAL_OUTLINES = {
    '#': `M-50 -44 Q-50 -47 -47 -48 L-26 -55 V-116 Q-26 -121 -21 -122 L-17 -123 Q-14 -124 -14 -119
        V-59 L14 -69 V-130 Q14 -135 19 -136 L23 -137 Q26 -138 26 -133
        V-73 L47 -80 Q50 -81 50 -77 V-54 Q50 -50 47 -49 L26 -42
        V24 L47 17 Q50 16 50 20 V44 Q50 47 47 48 L26 55 V116
        Q26 121 21 122 L17 123 Q14 124 14 119 V59 L-14 69 V130
        Q-14 135 -19 136 L-23 137 Q-26 138 -26 133 V73 L-47 80
        Q-50 81 -50 77 V54 Q-50 50 -47 49 L-26 42 V-24 L-47 -17
        Q-50 -16 -50 -20 Z M-14 -28 V38 L14 28 V-38 Z`,
    '♭': `M-45 -171 Q-45 -176 -39 -176 H-37 Q-32 -176 -32 -171
        V-26 C-21 -40 -7 -48 10 -48 C32 -48 45 -34 45 -13
        C45 16 15 35 -15 53 L-38 68 Q-45 72 -45 63 Z
        M-32 47 C-6 28 14 8 14 -17 C14 -29 9 -34 1 -34
        C-14 -34 -32 -14 -32 4 Z`,
    '♮': `M-33 -126 H-21 V-45 L33 -64 V125 H21 V45 L-33 64 Z
        M-21 -16 V31 L21 16 V-31 Z`,
    '𝄪': `M-55 -51 L-19 -47 Q-20 -24 0 -9 Q20 -24 19 -47 L55 -51
        L51 -16 Q28 -18 10 0 Q28 18 51 16 L55 51 L19 47 Q20 24 0 9
        Q-20 24 -19 47 L-55 51 L-51 16 Q-28 18 -10 0 Q-28 -18 -51 -16 Z`
};
const accidentalPaths = new Map();

function drawAccidental(ctx, sign) {
    const glyph = sign === '♭♭' ? '♭' : sign;
    if (!accidentalPaths.has(glyph)) accidentalPaths.set(glyph, new Path2D(ACCIDENTAL_OUTLINES[glyph]));
    const path = accidentalPaths.get(glyph);
    ctx.scale(.01, .01);
    if (sign === '♭♭') {
        ctx.translate(-43, 0);
        ctx.fill(path, 'evenodd');
        ctx.translate(86, 0);
    }
    ctx.fill(path, 'evenodd');
}

// Local origin is the G line through the curl or the F line between the dots.
// Paths are in staff spaces, with a tapered outer ribbon and open counters.
function drawClef(ctx, treble, x, y, unit) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(unit, unit);
    ctx.beginPath();
    if (treble) {
        ctx.moveTo(-.36, .48);
        ctx.bezierCurveTo(-1.24, -.09, -.54, -1.15, .31, -.96);
        ctx.bezierCurveTo(1.54, -.7, 1.32, 1.18, -.02, 1.18);
        ctx.bezierCurveTo(-1.56, 1.18, -1.89, -.64, -.86, -1.79);
        ctx.bezierCurveTo(-.23, -2.53, .89, -3.14, .53, -4.18);
        ctx.bezierCurveTo(.08, -3.99, -.23, -3.23, -.09, -2.28);
        ctx.lineTo(.54, 1.79);
        ctx.bezierCurveTo(.71, 2.94, -.92, 2.93, -.87, 2.1);
        ctx.bezierCurveTo(-.82, 1.51, .03, 1.75, -.26, 2.25);
        ctx.quadraticCurveTo(-.37, 2.42, -.6, 2.34);
        ctx.bezierCurveTo(-.23, 2.77, .52, 2.5, .4, 1.82);
        ctx.lineTo(-.24, -2.27);
        ctx.bezierCurveTo(-.45, -3.59, -.08, -4.47, .44, -4.82);
        ctx.bezierCurveTo(1.8, -2.48, -1.18, -1.78, -1.1, -.23);
        ctx.bezierCurveTo(-1.04, 1.59, 1.24, 1.34, .79, .02);
        ctx.bezierCurveTo(.51, -.84, -.98, -.4, -.36, .48);
    } else {
        ctx.moveTo(-1.17, 2.81);
        ctx.bezierCurveTo(.98, 1.54, .61, -.92, -.37, -.88);
        ctx.bezierCurveTo(-.85, -.87, -1.11, -.47, -1.1, -.13);
        ctx.bezierCurveTo(-.78, -.64, -.11, -.16, -.48, .29);
        ctx.bezierCurveTo(-.88, .73, -1.42, .2, -1.18, -.42);
        ctx.bezierCurveTo(-.83, -1.43, .87, -1.18, .88, .04);
        ctx.bezierCurveTo(.89, 1.22, -.07, 2.35, -1.17, 2.81);
        for (const dy of [-.5, .5]) {
            ctx.moveTo(1.46, dy);
            ctx.arc(1.28, dy, .18, 0, 2 * Math.PI);
        }
    }
    ctx.fill();
    ctx.restore();
}
