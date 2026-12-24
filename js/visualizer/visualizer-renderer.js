import { isPwaNetworkArtworkUrl } from '../network-music/pwa-connection.js';
import { createLayer, drawBackplates, paletteGradient, VisualizerEffects, applyEdgeFade, effectAmount, animatedEffects } from './visualizer-effects.js';

import { drawStyledText } from './visualizer-text.js';
import { lyricsForItem, lyricsFrame, lyricsOpacity, drawLyrics } from './visualizer-lyrics.js';
import { counterFrame, animateCounterFrame, drawCounter } from './visualizer-counter.js';
import { createAnalyzerDisplay } from './visualizer-analyzer-display.js';
import { TYPES_3D } from './visualizer-3d-types.js';
import { Display3D } from './visualizer-3d-display.js';
import { GlStage } from './visualizer-gl.js';
import { MidiMixerDisplay } from './visualizer-midi-mixer.js';
import { MidiEventListDisplay } from './visualizer-midi-event-list.js';
import { REFERENCE_WIDTH, COUNTER_DIGIT_FONTS, META_TEXT_TYPES, VISUAL_TYPES } from './visualizer-model.js';
import { VisualizerHDROutput } from './visualizer-hdr.js';
import { drawPlaybackControl, playbackControlContains } from './visualizer-playback-control.js';
import { drawSeekBar } from './visualizer-seek-bar.js';

const ANALYZER_TYPES = new Set(VISUAL_TYPES);
const ARTWORK_FADE_SECONDS = .6;

// Returns the [x, y, width, height] that places an image or video frame in a w x h box.
function fitRect(image, w, h, fit) {
    const sw = image.videoWidth || image.naturalWidth, sh = image.videoHeight || image.naturalHeight;
    if (fit === 'stretch') return [0, 0, w, h];
    const scale = fit === 'contain' ? Math.min(w / sw, h / sh) : Math.max(w / sw, h / sh);
    const iw = sw * scale, ih = sh * scale;
    return [(w - iw) / 2, (h - ih) / 2, iw, ih];
}

function drawPictures(renderer, ctx, item, w, h, image, fade, mix) {
    const drawPicture = (target, picture, alpha) => {
        const [x, y, iw, ih] = fitRect(picture, w, h, item.type === 'video' ? item.style.fit : 'cover');
        // Round the visible picture, which is smaller than the item when fitted inside.
        const cx = Math.max(0, x), cy = Math.max(0, y), cw = Math.min(w, x + iw) - cx, ch = Math.min(h, y + ih) - cy;
        target.save();
        target.globalAlpha = alpha;
        if (item.style.rounded) { target.beginPath(); target.roundRect(cx, cy, cw, ch, Math.min(cw, ch) * .06); target.clip(); }
        target.drawImage(picture, x, y, iw, ih); target.restore();
    };
    // Additive blending of complementary alphas crossfades without a translucent midpoint.
    ctx.save();
    const snapshot = fade?.snapshots?.[item.id];
    const blend = image && (snapshot || fade?.image) && mix > 0 && mix < 1;
    if (renderer.hdrActive) ctx.globalHDRHeadroom = Infinity;
    else if (blend) ctx.globalCompositeOperation = 'lighter';
    if (snapshot) {
        ctx.globalAlpha = 1 - mix;
        ctx.drawImage(snapshot, 0, 0, w, h);
    } else if (fade?.image) drawPicture(ctx, fade.image, 1 - mix);
    if (blend && renderer.hdrActive) {
        // Canvas2D lighter clips highlights. The glow compositor adds premultiplied layers in float16.
        const incoming = renderer.artworkBlendLayer ||= createLayer(w, h, true);
        if (incoming.width !== w) incoming.width = w;
        if (incoming.height !== h) incoming.height = h;
        const target = incoming.getContext('2d');
        target.globalHDRHeadroom = Infinity;
        target.clearRect(0, 0, w, h);
        drawPicture(target, image, mix);
        ctx.globalAlpha = 1;
        renderer.hdrOutput.glow(ctx, renderer.transparentPixel ||= createLayer(1, 1, true), incoming);
    } else if (image) drawPicture(ctx, image, mix);
    ctx.restore();
}

export class VisualizerRenderer {
    constructor(canvas, { hdrCanvas = null } = {}) {
        this.canvas = canvas;
        this.layers = new Map();
        this.effects = new VisualizerEffects();
        this.images = new Map();
        this.artworkImage = null;
        this.artworkFade = null;
        this.quality = 0;
        this.cost = 0;
        this.qualityFrames = 0;
        this.counterFonts = new Set();
        this.hdrOutput = hdrCanvas ? new VisualizerHDROutput(canvas, hdrCanvas) : null;
        this.hdrActive = false;
        // The item whose view is being rotated by hand; its automatic motion waits.
        this.heldViewItemId = null;
        this.glStage = null;
        this.getStage = () => this.glStage ||= new GlStage();
    }

    loadCounterFont(family) {
        if (this.counterFonts.has(family) || !COUNTER_DIGIT_FONTS.some(([value]) => value === family) || !document.fonts?.load) return;
        this.counterFonts.add(family);
        // Counter layers, including Clean Feed layers, are created in this document.
        // Loading must name digits: FontFaceSet's default space is outside our subset.
        document.fonts.load(`16px ${family}`, '0123456789').then(faces => {
            if (faces.length) for (const state of this.layers.values()) {
                if (state.type === 'counter') state.signature = '';
            }
        }).catch(error => console.warn('Counter font could not be loaded:', error));
    }

    image(url) {
        if (!url) return null;
        let image = this.images.get(url);
        if (!image) {
            image = new Image();
            if (isPwaNetworkArtworkUrl(url)) image.crossOrigin = 'anonymous';
            image.src = url;
            this.images.set(url, image);
        }
        return image.complete && image.naturalWidth ? image : null;
    }

    dispose() {
        for (const state of this.layers.values()) state.display?.dispose();
        this.layers.clear();
        this.effects.states.clear();
        this.artworkImage = null;
        this.artworkFade = null;
        this.images.clear();
        this.artworkBlendLayer = this.transparentPixel = null;
        this.hdrOutput?.dispose();
        this.glStage?.dispose();
        this.glStage = null;
    }

    setHdrEnabled(enabled) {
        this.hdrOutput?.setEnabled(enabled);
    }

    prepareOutput(hdr) {
        this.setHdrEnabled(hdr);
        const active = Boolean(this.hdrOutput?.prepare());
        if (active !== this.hdrActive) {
            for (const state of this.layers.values()) state.display?.dispose();
            this.layers.clear();
            this.effects = new VisualizerEffects(active ? this.hdrOutput : null);
            this.hdrActive = active;
            this.hdrStage = active ? createLayer(this.canvas.width, this.canvas.height, true) : null;
        }
        if (!active) this.hdrOutput?.show(false);
        const stage = this.hdrStage || this.canvas;
        if (stage.width !== this.canvas.width) stage.width = this.canvas.width;
        if (stage.height !== this.canvas.height) stage.height = this.canvas.height;
        return stage;
    }

    clear() {
        this.canvas.getContext('2d')?.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.hdrOutput?.show(false);
    }

    copyArtworkFrom(renderer) {
        this.artworkImage = renderer.artworkImage;
        this.artworkFade = renderer.artworkFade;
        for (const url of this.images.keys()) if (!renderer.images.has(url)) this.images.delete(url);
        for (const [url, image] of renderer.images) this.images.set(url, image);
    }

    copyFrom(renderer, { hdr = false } = {}) {
        const stage = this.prepareOutput(hdr);
        if (renderer.hdrActive !== this.hdrActive) return false;
        const ctx = stage.getContext('2d');
        if (this.hdrActive) ctx.globalHDRHeadroom = Infinity;
        ctx.clearRect(0, 0, stage.width, stage.height);
        ctx.drawImage(renderer.hdrStage || renderer.canvas, 0, 0, stage.width, stage.height);
        this.copyArtworkFrom(renderer);
        // Hit geometry belongs to the composited frame, including its effect transforms.
        this.hitRenderer = renderer;
        if (this.hdrActive) {
            try { this.hdrOutput.present(stage); }
            catch (error) { this.failHDR(error); return false; }
        }
        return true;
    }

    failHDR(error) {
        console.warn('Visualizer HDR frame failed; returning to SDR:', error);
        this.hdrOutput.failed = true;
        this.hdrOutput.dispose();
    }

    draw(layout, sources, metadata, time, options = {}) {
        try { this.drawFrame(layout, sources, metadata, time, options); }
        catch (error) {
            if (!this.hdrActive) throw error;
            this.failHDR(error);
            this.drawFrame(layout, sources, metadata, time, options);
        }
    }

    drawFrame(layout, sources, metadata, time, { editing = false, quality = 'auto', lyrics = null, video = null, counters = null, playback = {}, hdr = false } = {}) {
        const start = performance.now();
        const stage = this.prepareOutput(hdr), ctx = stage.getContext('2d');
        this.hitRenderer = null;
        if (!ctx || !stage.width || !stage.height) return;
        // Graphics scale with the output width on the 1280-wide basis, so a layout looks
        // the same at any resolution. Analyzer graphics additionally follow Graph Scale.
        const stageScale = stage.width / REFERENCE_WIDTH;
        const graphScale = stageScale * (layout.graphScale ?? 1);
        if (quality === 'high') this.quality = 0;
        if (quality === 'low') this.quality = 3;
        ctx.clearRect(0, 0, stage.width, stage.height);
        const modulators = sources.getModulators();
        const alive = new Set(['background']);
        const background = { id: 'background', type: 'background', rect: { x: 0, y: 0, w: 1, h: 1 }, ...layout.background };
        const artworkUrl = metadata?.artwork?.[0]?.src;
        const nextArtwork = this.image(artworkUrl), previousArtwork = this.artworkImage;
        // Track changes can clear the URL and then recreate it for identical bytes.
        // Keep decoded pixels until metadata settles and the replacement loads.
        if (nextArtwork) this.artworkImage = nextArtwork;
        else if (artworkUrl ? this.images.get(artworkUrl)?.complete : !metadata?.artworkPending) this.artworkImage = null;
        let artworkMix = this.artworkFade ? (time - this.artworkFade.start) / ARTWORK_FADE_SECONDS : 1;
        if (artworkMix >= 1) this.artworkFade = null;
        const interrupted = this.artworkImage !== previousArtwork && this.artworkFade;
        const previousMix = artworkMix;
        if (this.artworkImage !== previousArtwork) {
            this.artworkFade = { image: previousArtwork, start: time, snapshots: interrupted ? Object.create(null) : null };
            artworkMix = 0;
        }
        const imageUrls = new Set([layout.background.image, artworkUrl]);
        for (const url of this.images.keys()) if (!imageUrls.has(url)) this.images.delete(url);
        for (const item of [background, ...layout.items]) {
            if (['playback-control', 'seek-bar'].includes(item.type) && playback.available === false && !editing) continue;
            const artwork = item.type === 'artwork' || (item.type === 'video' && !video && item.style.artworkFallback);
            const image = item.type === 'video' && video ? video
                : artwork ? this.artworkImage : this.image(item.type === 'background' ? item.image : null);
            const fade = artwork ? this.artworkFade : null, mix = fade ? artworkMix : 1;
            const width = Math.max(1, Math.round(stage.width * item.rect.w));
            const height = Math.max(1, Math.round(stage.height * item.rect.h));
            if (artwork && interrupted) {
                // Flatten the visible blend once at this item's fit and size. Repeated changes
                // retain one source bitmap per artwork layer, including during a fade to transparent.
                const snapshot = createLayer(width, height, this.hdrActive);
                drawPictures(this, snapshot.getContext('2d'), item, width, height, previousArtwork, interrupted, previousMix);
                fade.snapshots[item.id] = snapshot;
            }
            // An absent picture has no visual layer or effect history, even while editing.
            if ((item.type === 'artwork' || item.type === 'video') && !image && !fade?.image && !fade?.snapshots?.[item.id]) continue;
            // currentTime changes before a seek's pixels are decoded. Only cache
            // that timestamp once its picture is available so paused seeks repaint.
            const videoTime = video && image === video && !video.seeking ? video.currentTime : null;
            const itemLyrics = item.type === 'lyrics' ? lyricsForItem(item, lyrics) : null;
            const lyricFrame = item.type === 'lyrics' ? lyricsFrame(item, itemLyrics, editing) : null;
            const counter = item.type === 'counter' ? counters?.get(item.id) : null;
            if (item.type === 'counter') this.loadCounterFont(item.style.fontFamily);
            const lyricOpacity = lyricFrame ? lyricsOpacity(item, itemLyrics, editing) : 1;
            if (lyricFrame && (!lyricOpacity || (!lyricFrame.rows.length && !lyricFrame.placeholder))) continue;
            alive.add(item.id);
            let state = this.layers.get(item.id);
            if (!state || state.type !== item.type) {
                state?.display?.dispose();
                state = { type: item.type, canvas: createLayer(width, height, this.hdrActive), signature: '', frame: null, image: null };
                this.layers.set(item.id, state);
            } else if (state.canvas.width !== width || state.canvas.height !== height) {
                state.canvas.width = width; state.canvas.height = height;
                state.signature = '';
            }
            let counterDisplay = null;
            if (item.type === 'counter') {
                const descriptor = counter || { time: 0, trackIndex: 0, playing: false, stamp: time };
                const animation = animateCounterFrame(counterFrame(item.params, descriptor.time, descriptor.trackIndex),
                    item.params, { stamp: time, ...descriptor }, state.counterAnimation);
                counterDisplay = animation.frame;
                state.counterAnimation = animation.state;
            }
            const frame = sources.getFrame(item.id);
            const text = counterDisplay || (lyricFrame ? lyricFrame.key : item.type === 'text' ? item.params.text : META_TEXT_TYPES.includes(item.type) ? metadata?.[item.type] : null);
            // Image identity is checked separately; never copy data URLs into a
            // per-frame signature, including the artwork metadata of other items.
            const signature = JSON.stringify([item.type, item.rect, item.channel,
                item.palette, item.style, item.effects, item.color, item.flipX, item.flipY, text, editing,
                ['counter', 'playback-control', 'seek-bar'].includes(item.type) ? item.params : null,
                ['playback-control', 'seek-bar'].includes(item.type) ? playback : null]);
            let changed = state.signature !== signature || state.frame !== frame || state.image !== image || state.videoTime !== videoTime ||
                state.mix !== mix || state.fade !== fade || Boolean(item.palette?.mode === 'gradient' && item.palette.motion.mode !== 'none');
            if (ANALYZER_TYPES.has(item.type)) {
                state.display ||= TYPES_3D[item.type] ? new Display3D(item, state.canvas, sources, this.getStage)
                    : item.type === 'midi' ? new MidiMixerDisplay(state.canvas, sources)
                    : item.type === 'midi-event-list' ? new MidiEventListDisplay(state.canvas, sources)
                    : createAnalyzerDisplay(item, state.canvas, sources, this.getStage);
                const rendered = state.display?.draw(item, time, width / graphScale, layout.background.themeColors, stageScale,
                    { quality: this.quality, motionHeld: item.id === this.heldViewItemId });
                changed = state.signature !== signature || state.image !== image || rendered !== false;
                state.signature = signature; state.frame = frame; state.image = image;
            } else if (changed) {
                this.drawItem(state, item, metadata, image, time, editing, lyricFrame, counterDisplay, playback, fade, mix);
                state.signature = signature; state.frame = frame; state.image = image; state.videoTime = videoTime; state.mix = mix; state.fade = fade;
            }
            const signal = state.display?.signalCanvas;
            const flipCanvas = !ANALYZER_TYPES.has(item.type);
            const output = this.effects.apply(item.id, signal || state.canvas, item.effects, time, modulators, this.quality,
                changed, flipCanvas && item.flipX, flipCanvas && item.flipY, stageScale,
                { width: stage.width, height: stage.height,
                    centerX: (item.rect.x + item.rect.w / 2) * stage.width,
                    centerY: (item.rect.y + item.rect.h / 2) * stage.height });
            const fades = item.effects.filter(effect => effect.enabled && effect.type === 'edge-fade')
                .map(effect => ({ effect, amount: effectAmount(effect, time, modulators) })).filter(entry => entry.amount > 0);
            let target = ctx, repaint = true;
            const isolate = fades.length || lyricOpacity < 1;
            let composite;
            if (isolate) {
                // Temporal fades retain decorations outside the item. Only Edge Fade
                // clips the composite to the item rectangle.
                const cw = fades.length ? width : stage.width, ch = fades.length ? height : stage.height;
                if (fades.length) {
                    state.fadeLayer ||= createLayer(cw, ch, this.hdrActive);
                    state.fadeMask ||= createLayer(cw, ch);
                    composite = state.fadeLayer;
                } else composite = state.lyricsLayer ||= createLayer(cw, ch, this.hdrActive);
                const resized = composite.width !== cw || composite.height !== ch;
                if (resized) {
                    composite.width = cw; composite.height = ch;
                    if (fades.length) { state.fadeMask.width = cw; state.fadeMask.height = ch; }
                }
                repaint = changed || resized || Boolean(lyricFrame) || animatedEffects(item.effects);
                target = composite.getContext('2d');
                if (repaint) {
                    target.clearRect(0, 0, cw, ch);
                    target.save();
                    if (fades.length) target.translate(-item.rect.x * stage.width, -item.rect.y * stage.height);
                }
            }
            if (repaint) {
                const ctx = target;
                drawBackplates(ctx, item.rect.x * stage.width, item.rect.y * stage.height, width, height,
                    item.effects, time, modulators, stageScale);
                if (state.display?.underlayCanvas) ctx.drawImage(state.display.underlayCanvas,
                    item.rect.x * stage.width, item.rect.y * stage.height, width, height);
                ctx.save();
                ctx.globalAlpha = output.opacity;
                ctx.translate((item.rect.x + item.rect.w / 2) * stage.width, (item.rect.y + item.rect.h / 2) * stage.height);
                ctx.scale(flipCanvas && item.flipX ? -1 : 1, flipCanvas && item.flipY ? -1 : 1);
                const paddingX = output.paddingX || 0, paddingY = output.paddingY || 0;
                const bounds = output.bounds || { x: -width / 2 - paddingX, y: -height / 2 - paddingY,
                    w: width + paddingX * 2, h: height + paddingY * 2 };
                if (state.lyricsMeasurements?.hits?.length || state.counterBounds || state.playbackBounds || state.seekBounds) {
                    // Retain the actual source-to-stage geometry, including effects and flips.
                    const originX = fades.length ? item.rect.x * stage.width : 0;
                    const originY = fades.length ? item.rect.y * stage.height : 0;
                    const matrix = new DOMMatrix().translate(originX, originY).multiply(ctx.getTransform())
                        .translate(bounds.x, bounds.y).scale(bounds.w / output.canvas.width, bounds.h / output.canvas.height);
                    state.hitTransform = (output.inputTransform ? matrix.multiply(output.inputTransform) : matrix).inverse();
                    state.hitClipped = Boolean(fades.length || !output.bounds);
                    state.hitVisible = output.opacity > 0;
                }
                ctx.drawImage(output.canvas, bounds.x, bounds.y, bounds.w, bounds.h);
                ctx.restore();
                if (signal) ctx.drawImage(state.canvas, (item.rect.x + item.rect.w / 2) * stage.width - width / 2,
                    (item.rect.y + item.rect.h / 2) * stage.height - height / 2, width, height);
                for (const label of state.display?.overflowLevelValues || []) {
                    ctx.save();
                    const { text, x: labelX, y: labelY, ...style } = label;
                    Object.assign(ctx, style);
                    const metrics = ctx.measureText(text);
                    const minX = metrics.actualBoundingBoxLeft ?? (label.textAlign === 'right' ? metrics.width : metrics.width / 2);
                    const maxX = stage.width - (metrics.actualBoundingBoxRight ?? (label.textAlign === 'right' ? 0 : metrics.width / 2));
                    const x = (item.rect.x + item.rect.w / 2) * stage.width - width / 2 + labelX;
                    const y = (item.rect.y + item.rect.h / 2) * stage.height - height / 2 + labelY;
                    const draw = method => {
                        // Off-frame labels follow their item and clip naturally at the scene edge.
                        if (item.rect.x < 0 || item.rect.x + item.rect.w > 1) ctx[method](text, x, y);
                        else if (minX > maxX) {
                            ctx.textAlign = 'center';
                            ctx[method](text, stage.width / 2, y, Math.max(1, stage.width - 2));
                        } else ctx[method](text, Math.max(minX, Math.min(maxX, x)), y);
                    };
                    draw('strokeText');
                    draw('fillText');
                    ctx.restore();
                }
            }
            if (isolate) {
                if (repaint) {
                    target.restore();
                    for (const { effect, amount } of fades) applyEdgeFade(target, state.fadeMask, effect, amount);
                }
                ctx.save();
                ctx.globalAlpha *= lyricOpacity;
                ctx.drawImage(composite, fades.length ? item.rect.x * stage.width : 0, fades.length ? item.rect.y * stage.height : 0);
                ctx.restore();
            }
        }
        for (const [id, state] of this.layers) if (!alive.has(id)) { state.display?.dispose(); this.layers.delete(id); }
        this.effects.prune(alive);
        if (this.hdrActive) this.hdrOutput.present(stage);
        if (quality === 'auto') {
            this.cost = this.cost * .95 + (performance.now() - start) * .05;
            if (this.glStage?.isGpuLate() && this.quality < 3) {
                this.glStage.bestQuality = ++this.quality;
                this.qualityFrames = 0;
            } else if (++this.qualityFrames >= 120) {
                if (this.cost > 12 && this.quality < 3) this.quality++;
                else if (this.cost < 5 && this.quality > (this.glStage?.bestQuality ?? 0)) this.quality--;
                this.qualityFrames = 0;
            }
        }
    }

    // Returns the playback time of the synced lyric row drawn under a normalized stage point, or null.
    lyricsSeekTime(layout, x, y) {
        if (this.hitRenderer) return this.hitRenderer.lyricsSeekTime(layout, x, y);
        for (const item of layout.items.toReversed()) {
            const state = item.type === 'lyrics' ? this.layers.get(item.id) : null;
            const hits = state?.lyricsMeasurements?.hits;
            if (!hits?.length) continue;
            const point = this.hitPoint(state, item, x, y);
            if (!point) continue;
            const hit = hits.find(row => point.x >= row.left && point.x <= row.right && point.y >= row.top && point.y <= row.bottom);
            if (hit) return hit.time;
        }
        return null;
    }

    hitPoint(state, item, x, y) {
        if (!state?.hitTransform || state.hitVisible === false) return null;
        if (state.hitClipped && (x < item.rect.x || x > item.rect.x + item.rect.w ||
            y < item.rect.y || y > item.rect.y + item.rect.h)) return null;
        const point = state.hitTransform.transformPoint({ x: x * this.canvas.width, y: y * this.canvas.height });
        return Number.isFinite(point.x) && Number.isFinite(point.y) && point.x >= 0 && point.x <= state.canvas.width &&
            point.y >= 0 && point.y <= state.canvas.height ? point : null;
    }

    counterAt(layout, x, y) {
        if (this.hitRenderer) return this.hitRenderer.counterAt(layout, x, y);
        for (const item of layout.items.toReversed()) {
            const state = item.type === 'counter' ? this.layers.get(item.id) : null;
            const bounds = state?.counterBounds, point = bounds && this.hitPoint(state, item, x, y);
            if (point && point.x >= bounds.left && point.x <= bounds.right && point.y >= bounds.top && point.y <= bounds.bottom) return item.id;
        }
        return null;
    }

    seekBarValue(layout, id, x, y) {
        if (this.hitRenderer) return this.hitRenderer.seekBarValue(layout, id, x, y);
        const state = this.layers.get(id), bounds = state?.seekBounds;
        if (!bounds || !layout.items.some(item => item.id === id && item.type === 'seek-bar') ||
            !state.hitTransform || state.hitVisible === false || bounds.right <= bounds.left) return null;
        const point = state.hitTransform.transformPoint({ x: x * this.canvas.width, y: y * this.canvas.height });
        return Number.isFinite(point.x) ? Math.max(0, Math.min(1, (point.x - bounds.left) / (bounds.right - bounds.left))) : null;
    }

    seekBarAt(layout, x, y) {
        const hit = this.playbackItemAt(layout, x, y);
        return hit && 'value' in hit ? hit : null;
    }

    playbackControlAt(layout, x, y) {
        const hit = this.playbackItemAt(layout, x, y);
        return hit?.action ? hit : null;
    }

    playbackItemAt(layout, x, y) {
        if (this.hitRenderer) return this.hitRenderer.playbackItemAt(layout, x, y);
        for (const item of layout.items.toReversed()) {
            if (item.type !== 'playback-control' && item.type !== 'seek-bar') continue;
            const state = this.layers.get(item.id), point = this.hitPoint(state, item, x, y);
            if (!point) continue;
            if (state.playbackBounds && playbackControlContains(state.playbackBounds, point)) {
                return { id: item.id, action: item.params.action };
            }
            if (state.seekBounds && point.y >= state.seekBounds.top && point.y <= state.seekBounds.bottom) {
                return { id: item.id, value: this.seekBarValue(layout, item.id, x, y) };
            }
        }
        return null;
    }

    drawItem(state, item, metadata, image, time, editing, lyricFrame, counterDisplay, playback, fade = null, mix = 1) {
        const canvas = state.canvas, ctx = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
        if (this.hdrActive) ctx.globalHDRHeadroom = Infinity;
        ctx.clearRect(0, 0, w, h);
        if (item.type === 'background') {
            ctx.fillStyle = item.color; ctx.fillRect(0, 0, w, h);
            if (image) ctx.drawImage(image, ...fitRect(image, w, h, 'cover'));
        } else if (item.type === 'artwork' || item.type === 'video') {
            drawPictures(this, ctx, item, w, h, image, fade, mix);
        } else if (META_TEXT_TYPES.includes(item.type) || item.type === 'text') {
            const raw = item.type === 'text' ? item.params.text
                : metadata?.[item.type] || (editing ? { title: 'Track title', album: 'Album', artist: 'Artist', 'track-info': 'Track information' }[item.type] : '');
            drawStyledText(ctx, raw, item.style, w, h, this.canvas.width / REFERENCE_WIDTH,
                item.palette.mode === 'solid' ? item.palette.color : paletteGradient(ctx, item.palette, w, time, false, h));
        } else if (item.type === 'seek-bar') {
            state.seekBounds = drawSeekBar(ctx, item, w, h, this.canvas.width / REFERENCE_WIDTH,
                item.palette.mode === 'solid' ? item.palette.color : paletteGradient(ctx, item.palette, w, time, false, h), { ...playback, editing });
        } else if (item.type === 'playback-control') {
            state.playbackBounds = drawPlaybackControl(ctx, item, w, h, this.canvas.width / REFERENCE_WIDTH,
                item.palette.mode === 'solid' ? item.palette.color : paletteGradient(ctx, item.palette, w, time, false, h), { ...playback, editing });
        } else if (item.type === 'counter') {
            if (item.palette.mode === 'gradient') state.counterPaintLayer ||= createLayer(w, h);
            state.counterBounds = drawCounter(ctx, item, counterDisplay, w, h, this.canvas.width / REFERENCE_WIDTH,
                item.palette.mode === 'solid' ? item.palette.color : paletteGradient(ctx, item.palette, w, time, false, h), state.counterPaintLayer);
        } else if (item.type === 'lyrics') {
            if (item.palette.mode === 'gradient') {
                state.glyphMask ||= createLayer(w, h);
                if (state.glyphMask.width !== w) state.glyphMask.width = w;
                if (state.glyphMask.height !== h) state.glyphMask.height = h;
            }
            drawLyrics(ctx, item, lyricFrame, w, h, this.canvas.width / REFERENCE_WIDTH,
                item.palette.mode === 'solid' ? item.palette.color : paletteGradient(ctx, item.palette, w, time, false, h),
                item.palette.mode === 'gradient' ? state.glyphMask : null, state.lyricsMeasurements ||= {});
        } else if (item.type === 'shape') {
            this.drawShape(ctx, item, w, h, time);
        }
    }

    drawShape(ctx, item, w, h, time) {
        const style = item.style, scale = this.canvas.width / REFERENCE_WIDTH;
        const border = Math.min(style.borderWidth * scale, w / 2, h / 2);
        const inset = border / 2, width = w - border, height = h - border;
        const paint = item.palette.mode === 'solid' ? item.palette.color : paletteGradient(ctx, item.palette, w, time, false, h);
        ctx.save();
        ctx.beginPath();
        if (style.shape === 'ellipse') {
            ctx.ellipse(w / 2, h / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
        } else if (style.shape === 'triangle') {
            ctx.moveTo(w / 2, inset); ctx.lineTo(w - inset, h - inset); ctx.lineTo(inset, h - inset); ctx.closePath();
        } else if (style.shape === 'line') {
            ctx.moveTo(inset, h / 2); ctx.lineTo(w - inset, h / 2);
        } else {
            ctx.roundRect(inset, inset, width, height, Math.min(style.radius * scale, width / 2, height / 2));
        }
        if (style.shape !== 'line' && style.fillOpacity > 0) {
            ctx.globalAlpha = style.fillOpacity; ctx.fillStyle = paint; ctx.fill();
        }
        if (border > 0 && style.borderOpacity > 0) {
            ctx.globalAlpha = style.borderOpacity;
            ctx.strokeStyle = style.shape === 'line' ? paint : style.borderColor;
            ctx.lineWidth = border; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke();
        }
        ctx.restore();
    }

}
