// Draws one 3D item: owns its analysis, camera, and labels, and pastes the shared WebGL picture into the item.
//
// What a type shows is its content, an object with:
//   setup(plugin)                       optional; prepares the analyzer's plugin once.
//   update(item, analyzer, time, aspect) reads the analysis. Sets `outline`, the points that the camera keeps in
//                                       view (a new array whenever they change), and `floorLevel`.
//   create(stage, scope)                makes its GL objects, again after a lost context.
//   prepare(view, item)                 uploads what changed.
//   draw(view, item)                    draws view.pass, 'scene' or 'emission'. The latter collects the light that
//                                       blooms: (color * light, light), and 0 for what hides light.
//   labels(item, camera)                returns [{ text, position, normal, outward, color, light }]. With a normal, the text shows only
//                                       from its side. With an outward direction, it stands beside the position and stays in the frame.
//                                       A light from 0 to 1 brightens it.
// FieldContent does all of this for types whose feed (visualizer-3d-feeds.js) writes rows of values.
import { createAnalyzerState } from './visualizer-analyzer-display.js';
import { createLayer } from './visualizer-effects.js';
import { DEFAULT_THEME_COLORS } from './visualizer-model.js';
import { drawUnavailable } from './visualizer-gl.js';
import { SceneView } from './visualizer-gl-parts.js';
import {
    FIELD_OF_VIEW, createCamera, fitOffset, motionAngles, motionDistance, movedBasis, project, viewProjection
} from './visualizer-3d-math.js';
import { FieldContent } from './visualizer-3d-field.js';
import { SpectrumFeed, NotesFeed, OscilloscopeFeed, StereoFeed } from './visualizer-3d-feeds.js';
import { ChromaContent } from './visualizer-3d-chroma.js';
import { RhythmContent } from './visualizer-3d-rhythm.js';
import { TonnetzContent } from './visualizer-3d-tonnetz.js';

const CONTENTS = {
    'spectrum-3d': () => new FieldContent(new SpectrumFeed()),
    'notes-3d': () => new FieldContent(new NotesFeed()),
    'oscilloscope-3d': () => new FieldContent(new OscilloscopeFeed()),
    'stereo-3d': () => new FieldContent(new StereoFeed()),
    'chroma-3d': () => new ChromaContent(),
    'rhythm-analyzer-3d': () => new RhythmContent(),
    'tonnetz-3d': () => new TonnetzContent()
};
const MARGIN = 1.04; // Room for the glow around the outline.

export class Display3D {
    constructor(item, canvas, sources, getStage) {
        this.canvas = canvas;
        this.context = canvas.getContext('2d');
        this.getStage = getStage;
        this.analyzer = createAnalyzerState(item, sources);
        this.content = CONTENTS[item.type]();
        this.content.setup?.(this.analyzer.plugin);
        this.elapsed = 0;
    }

    draw(item, time, cssWidth, themeColors, textScale, { quality, motionHeld }) {
        const { width, height } = this.canvas;
        const { content, context } = this;
        const aspect = width / height;
        const graphScale = width / cssWidth / textScale;
        const colorOf = role => themeColors?.[role] ?? DEFAULT_THEME_COLORS[role];
        this.analyzer.sync(item);
        content.update(item, this.analyzer, time, aspect);
        const camera = this.cameraAt(item.params, time, aspect, motionHeld);
        const stage = this.getStage();
        let view;
        const image = stage.render({
            width, height, quality, bloom: item.params.bloom / 100, toned: true,
            prepare: () => {
                if (this.generation !== stage.generation) {
                    this.scope = stage.createScope();
                    content.create(stage, this.scope);
                    this.generation = stage.generation;
                }
                view = new SceneView(stage, camera, viewProjection(camera, aspect), {
                    reach: this.reach, floorLevel: content.floorLevel, ink: rgbOf(context, colorOf('graph-grid-strong')),
                    strokeScale: graphScale
                });
                content.prepare(view, item);
            },
            draw: (pass, w, h) => {
                view.begin(pass, w, h);
                content.draw(view, item);
                stage.gl.bindVertexArray(null);
            }
        });
        this.resizeSignal(width, height);
        const signal = this.signalCanvas.getContext('2d');
        signal.clearRect(0, 0, width, height);
        context.clearRect(0, 0, width, height);
        if (image) {
            signal.save();
            signal.translate(item.flipX ? width : 0, item.flipY ? height : 0);
            signal.scale(item.flipX ? -1 : 1, item.flipY ? -1 : 1);
            signal.drawImage(image.canvas, image.x, image.y, image.width, image.height, 0, 0, width, height);
            signal.restore();
            if (item.params.showAxisNumbers) this.drawLabels(item, camera, signal, colorOf, textScale, graphScale);
        } else if (!stage.lost) drawUnavailable(context, colorOf('text-primary'), width / cssWidth);
    }

    // The item's effects apply to this layer, and the labels on the item's canvas stay clear.
    resizeSignal(width, height) {
        if (this.signalCanvas?.width !== width || this.signalCanvas.height !== height) {
            this.signalCanvas = createLayer(width, height);
        }
    }

    // The motion starts from the chosen view and is no part of it. It keeps the picture in the middle of the frame.
    cameraAt(view, time, aspect, held) {
        const { yaw, elevation, distance, motion, motionSpeed } = view;
        const { outline } = this.content;
        const viewKey = `${yaw} ${elevation}`;
        const fitKey = `${viewKey} ${motion} ${aspect}`;
        if (held || viewKey !== this.viewKey) this.elapsed = 0;
        else if (time > this.time) this.elapsed += (time - this.time) * motionSpeed / 100;
        this.time = time;
        this.viewKey = viewKey;
        if (this.fitKey !== fitKey || this.fitted !== outline) {
            this.fitKey = fitKey;
            this.fitted = outline;
            this.fit = motionDistance(outline, view, FIELD_OF_VIEW, aspect) * MARGIN;
        }
        const basis = movedBasis(view, motionAngles(motion, this.elapsed));
        this.reach = this.fit * distance / 100;
        return createCamera(basis, fitOffset(outline, basis, FIELD_OF_VIEW, aspect, this.fit), this.reach, FIELD_OF_VIEW);
    }

    drawLabels(item, camera, signal, colorOf, textScale, graphScale) {
        const { context } = this;
        const { width, height } = this.canvas;
        const short = Math.min(width, height);
        const size = Math.max(11, graphScale * Math.min(short * .05, Math.max(17 * textScale, short * .028)));
        const taken = [];
        context.save();
        signal.save();
        for (const target of [context, signal]) {
            target.font = `${size}px sans-serif`;
            target.textAlign = 'center';
            target.textBaseline = 'middle';
        }
        // A dark edge keeps the text readable on a bright background.
        context.strokeStyle = colorOf('graph-bg-deep');
        context.lineWidth = size * .16;
        context.lineJoin = 'round';
        // The picture makes way for the text.
        signal.globalCompositeOperation = 'destination-out';
        signal.globalAlpha = .75;
        signal.lineWidth = size * .5;
        signal.lineJoin = 'round';
        for (const { text, position, normal, outward, color, light = 0 } of this.content.labels(item, camera)) {
            if (normal?.reduce((sum, value, i) => sum + value * (camera.eye[i] - position[i]), 0) < 0) continue;
            let { x, y, depth } = project(position, camera, width, height);
            if (depth <= 0) continue;
            const half = context.measureText(text).width / 2 + size * .3;
            const tall = size * .6;
            if (outward) {
                const next = project(position.map((value, i) => value + outward[i] * .01), camera, width, height);
                const length = Math.hypot(next.x - x, next.y - y) || 1;
                const across = (next.x - x) / length;
                const down = (next.y - y) / length;
                const away = Math.abs(across) * half + Math.abs(down) * tall + size * .3;
                const besideX = x + across * away;
                const besideY = y + down * away;
                x = Math.min(width - half, Math.max(half, besideX));
                y = Math.min(height - tall, Math.max(tall, besideY));
                if (Math.hypot(x - besideX, y - besideY) > .15 * Math.max(width, height)) continue;
            } else if (x < half || x > width - half || y < tall || y > height - tall) continue;
            if (item.flipX) x = width - x;
            if (item.flipY) y = height - y;
            if (taken.some(other => Math.abs(other.x - x) < other.half + half && Math.abs(other.y - y) < tall * 2)) continue;
            taken.push({ x, y, half });
            const ink = `color-mix(in srgb, ${colorOf('graph-label')}, ${colorOf('text-primary')} ${35 + 65 * light}%)`;
            context.fillStyle = color ? `color-mix(in srgb, ${ink}, rgb(${color.join(' ')}) 45%)` : ink;
            context.strokeText(text, x, y);
            context.fillText(text, x, y);
            signal.strokeText(text, x, y);
        }
        signal.restore();
        context.restore();
    }

    dispose() {
        this.analyzer.dispose();
        this.scope?.dispose();
    }
}

// Red, green, and blue from 0 to 1 of any CSS color.
function rgbOf(context, color) {
    context.fillStyle = color;
    const value = context.fillStyle;
    return value[0] === '#' ? [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16) / 255)
        : value.match(/[\d.]+/g).slice(0, 3).map(channel => channel / 255);
}
