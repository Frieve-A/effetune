// The WebGL2 context, render targets and bloom shared by the 3D items of one Visualizer.
// Colors stay in display space (sRGB values) and are premultiplied by alpha throughout.
const MAX_SIZES = [1920, 1440, 1080, 800]; // Longest side of the scene for each quality step.
const BLOOM_LEVELS = 4;
// A frame that the GPU has not finished after this time is late.
// The quality drops after this many more late frames than timely ones.
const LATE_MS = 15, LATE_FRAMES = 30;
// The quality may rise again this long after the GPU was last late, and twice as long after each further try.
const RETRY_MS = 30000;
// Blur step in texels per pixel of the item's shorter side: the spread follows the item, not its resolution.
const BLUR_STEP = 1.2 / 1080;
// How much of each wider, softer level is added to the finer one below it.
const WIDE_LIGHT = .6;

const DRAW_STATES = {
    opaque: { depth: 'LESS', depthWrite: true },
    depth: { depth: 'LESS', depthWrite: true, colorWrite: false },
    translucent: { depth: 'LEQUAL', blend: 'ONE_MINUS_SRC_ALPHA' },
    additive: { depth: 'LEQUAL', blend: 'ONE' }
};

const SCREEN_VERTEX = `#version 300 es
precision highp float;
out vec2 vUV;
void main() {
    vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));
    vUV=p; gl_Position=vec4(p*2.-1.,0.,1.);
}`;
// Reads only the item's part of a target: the rest holds pixels of larger items.
const READ_REGION = `
vec4 read(sampler2D image,vec2 region,vec2 uv) {
    return texture(image,clamp(uv*region,vec2(.5),region-.5)/vec2(textureSize(image,0)));
}`;
const BLUR_FRAGMENT = `#version 300 es
precision highp float; precision highp sampler2D;
in vec2 vUV;
uniform sampler2D uImage;
uniform vec2 uRegion;
uniform vec2 uStep;
uniform float uGain;
out vec4 outColor;
${READ_REGION}
void main() {
    vec4 color=read(uImage,uRegion,vUV)*.227027;
    color+=(read(uImage,uRegion,vUV+uStep*1.384615)+read(uImage,uRegion,vUV-uStep*1.384615))*.316216;
    color+=(read(uImage,uRegion,vUV+uStep*3.230769)+read(uImage,uRegion,vUV-uStep*3.230769))*.070270;
    outColor=color*uGain;
}`;
const COMPOSITE_FRAGMENT = `#version 300 es
precision highp float; precision highp sampler2D;
in vec2 vUV;
uniform sampler2D uScene;
uniform sampler2D uLight;
uniform vec2 uRegion;
uniform vec2 uBloom;
uniform bool uToned;
out vec4 outColor;
${READ_REGION}
float brightest(vec3 color) { return max(color.r,max(color.g,color.b)); }
// Compresses light by its brightest channel, so that it keeps its hue. Only far beyond the range it turns white.
vec3 toned(vec3 scene,vec3 light) {
    float peak=brightest(light);
    vec3 color=scene+light*(1.-exp(-peak))/max(peak,1e-4)*(1.-.5*brightest(scene));
    return mix(color/max(1.,brightest(color)),vec3(1.),.7*smoothstep(1.,3.,peak));
}
void main() {
    vec4 scene=texelFetch(uScene,ivec2(gl_FragCoord.xy),0);
    vec4 light=uBloom.x>0.?read(uLight,uRegion,vUV):vec4(0.);
    vec3 glow=light.rgb*uBloom.x;
    float cover=light.a*uBloom.y;
    // Light also covers a bright background. Toned light covers it only as fast as its color grows, or its edge would be dark.
    cover=uToned?1.-exp(-cover):min(1.,cover);
    vec4 color=vec4(uToned?toned(scene.rgb,glow):scene.rgb+glow,scene.a+(1.-scene.a)*cover);
    // Firefox garbles a color beyond its alpha when it is filtered or read back.
    if(uToned) color.a=max(color.a,brightest(color.rgb));
    // One offset within half an 8-bit step for all channels hides banding and keeps clear pixels clear.
    float dither=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))))-.5;
    outColor=color+dither*.99/255.;
}`;

// Stands in for a program that is not ready: it draws nothing.
const BLANK_VERTEX = `#version 300 es
void main() { gl_Position=vec4(2.,2.,2.,1.); }`;
const BLANK_FRAGMENT = `#version 300 es
precision highp float;
out vec4 outColor;
void main() { outColor=vec4(0.); }`;

// A reason why this browser cannot draw, as opposed to a programming error.
class StageError extends Error {}

// Starts to compile without waiting; finishProgram completes the entry.
function startProgram(gl, vertex, fragment) {
    const program = gl.createProgram();
    const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].map(([type, source]) => {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        return shader;
    });
    gl.linkProgram(program);
    return { program, shaders, uniforms: {} };
}

// Waits for the driver if it is still compiling.
function finishProgram(gl, entry) {
    const { program, shaders, uniforms } = entry;
    if (gl.getProgramParameter(program, gl.LINK_STATUS)) {
        for (let index = 0; index < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); index++) {
            const { name } = gl.getActiveUniform(program, index);
            uniforms[name.replace('[0]', '')] = gl.getUniformLocation(program, name);
        }
    } else {
        const logs = [...shaders.map(shader => gl.getShaderInfoLog(shader)), gl.getProgramInfoLog(program)];
        entry.error = new StageError(logs.filter(Boolean).join('\n'));
        gl.deleteProgram(program);
    }
    for (const shader of shaders) gl.deleteShader(shader);
    entry.shaders = null;
    return entry;
}

// GL objects that are released together.
class GlScope {
    constructor(gl) {
        this.gl = gl;
        this.objects = [];
    }

    // kind: 'Buffer', 'VertexArray', 'Texture', 'Framebuffer' or 'Renderbuffer'.
    create(kind) {
        const object = this.gl[`create${kind}`]();
        this.objects.push([kind, object]);
        return object;
    }

    // An empty texture of a sized format, left bound to the active unit.
    texture(format, width, height, filter) {
        const gl = this.gl, texture = this.create('Texture');
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl[format], width, height);
        for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, name, gl[filter]);
        for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, name, gl.CLAMP_TO_EDGE);
        return texture;
    }

    dispose() {
        for (const [kind, object] of this.objects) this.gl[`delete${kind}`](object);
        this.objects = [];
    }
}

// The part of a target that an item of w x h scene pixels uses.
const regionOf = ({ level }, w, h) => [Math.max(1, w >> level), Math.max(1, h >> level)];

export class GlStage {
    constructor() {
        this.canvas = document.createElement('canvas');
        this.canvas.width = this.canvas.height = 1;
        this.gl = this.canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, premultipliedAlpha: true });
        this.failed = !this.gl;
        if (this.failed) console.warn('3D views are unavailable: WebGL2 could not be started.');
        // Items recreate their GL objects when this number changes.
        this.generation = 1;
        this.programs = new Map();
        this.targets = null;
        this.pending = false;
        this.watchGpu();
        this.onLost = event => event.preventDefault();
        this.onRestored = () => {
            this.generation++;
            this.failed = false;
            this.programs.clear();
            this.blank = null;
            this.targets = null;
        };
        this.canvas.addEventListener('webglcontextlost', this.onLost);
        this.canvas.addEventListener('webglcontextrestored', this.onRestored);
    }

    // True while there is no picture but one may still come: the browser has taken the context away,
    // or the last `render` found programs that are not ready.
    get lost() {
        return this.pending || Boolean(this.gl?.isContextLost());
    }

    createScope() {
        this.watchGpu();
        return new GlScope(this.gl);
    }

    // Starts to watch the GPU afresh, as other items are another load.
    watchGpu() {
        this.drawn = false;
        this.fence = null;
        this.lateFrames = 0;
        // The step that the automatic quality must not exceed until the next try.
        this.bestQuality = 0;
        this.retryMs = RETRY_MS;
    }

    // Call after all drawing of each frame. Returns true when the GPU keeps finishing late; it never waits for the GPU.
    isGpuLate() {
        if (!this.drawn) {
            this.watchGpu();
            return false;
        }
        this.drawn = false;
        const gl = this.gl, now = performance.now();
        if (this.fence) {
            const finished = gl.getSyncParameter(this.fence, gl.SYNC_STATUS) === gl.SIGNALED;
            if (!finished && now - this.fenceTime < LATE_MS) return false;
            gl.deleteSync(this.fence);
            this.lateFrames = Math.max(0, this.lateFrames + (finished ? -1 : 1));
        }
        this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        this.fenceTime = now;
        gl.flush();
        if (this.lateFrames > LATE_FRAMES) {
            this.lateFrames = 0;
            this.lateTime = now;
            return true;
        }
        if (this.bestQuality && now - this.lateTime > this.retryMs) {
            this.bestQuality = 0;
            this.retryMs *= 2;
        }
        return false;
    }

    // Returns { program, uniforms }, compiled once and shared by every item that uses the name.
    // Until it is ready, sets `pending` and returns a program that draws nothing, so that one frame
    // starts all programs of an item and none of them holds up the page.
    program(name, vertex, fragment) {
        const { gl } = this;
        let entry = this.programs.get(name);
        if (!entry) {
            entry = startProgram(gl, vertex, fragment);
            this.programs.set(name, entry);
        }
        if (entry.shaders) {
            const parallel = gl.getExtension('KHR_parallel_shader_compile');
            if (parallel && !gl.getProgramParameter(entry.program, parallel.COMPLETION_STATUS_KHR)) {
                this.pending = true;
                return this.blank ||= finishProgram(gl, startProgram(gl, BLANK_VERTEX, BLANK_FRAGMENT));
            }
            finishProgram(gl, entry);
            if (entry.error && !gl.isContextLost()) console.warn(`3D shader "${name}" could not be prepared:`, entry.error);
        }
        if (entry.error) throw entry.error;
        return entry;
    }

    // Sets every blend, depth, culling and mask state, so nothing carries over from the previous draw.
    setState(name) {
        const gl = this.gl, { depth, depthWrite = false, colorWrite = true, blend } = DRAW_STATES[name];
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl[depth]);
        gl.depthMask(depthWrite);
        gl.colorMask(colorWrite, colorWrite, colorWrite, colorWrite);
        gl.disable(gl.CULL_FACE);
        if (blend) {
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl[blend]);
        } else gl.disable(gl.BLEND);
    }

    // Returns { canvas, x, y, width, height } to pass to drawImage within the same task,
    // or null when nothing can be drawn (see `lost` and `drawUnavailable`).
    //   quality or maxSize: the quality step, or a fixed longest side of the scene, which no late GPU lowers
    //   bloom, bloomAlpha: how much the blurred emission adds to the color and to the alpha
    //   toned: compresses strong light with its hue instead of clipping it
    //   prepare(): creates and updates GL objects; runs before a target is bound
    //   draw(pass, width, height): draws the 'scene', then the 'emission' as (color * light, light)
    //     with occluders as zero; the size is that of the scene in pixels for both passes
    render(options) {
        this.pending = false;
        if (this.failed || this.lost) return null;
        try {
            return this.paint(options);
        } catch (error) {
            if (this.gl.isContextLost() || error instanceof StageError) return null;
            throw error;
        }
    }

    paint({ width, height, quality, maxSize = MAX_SIZES[quality], bloom, bloomAlpha = bloom,
        levels = BLOOM_LEVELS, blurStep, toned = false, prepare, draw }) {
        const scale = Math.min(1, maxSize / Math.max(width, height));
        const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
        if (!this.targets || w > this.canvas.width || h > this.canvas.height) this.allocate(w, h);
        const blur = this.program('stage-blur', SCREEN_VERTEX, BLUR_FRAGMENT);
        const composite = this.program('stage-composite', SCREEN_VERTEX, COMPOSITE_FRAGMENT);
        prepare();
        if (this.pending) return null;
        const gl = this.gl, { multisample, scene, emission, pyramid } = this.targets;
        const glowing = bloom > 0 && quality !== MAX_SIZES.length - 1;
        this.begin(multisample, w, h);
        draw('scene', w, h);
        if (glowing) {
            this.begin(emission, w, h);
            draw('emission', w, h);
        }
        if (this.pending) return null;
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, multisample.framebuffer);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, scene.framebuffer);
        gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        if (glowing) this.blur(blur, emission, pyramid.slice(0, levels), w, h, blurStep ?? Math.min(w, h) * BLUR_STEP);

        const { uniforms } = composite;
        this.setState('opaque');
        gl.useProgram(composite.program);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, w, h);
        gl.uniform1i(uniforms.uScene, 0);
        gl.uniform1i(uniforms.uLight, 1);
        gl.uniform2f(uniforms.uBloom, glowing ? bloom : 0, bloomAlpha);
        gl.uniform1i(uniforms.uToned, toned);
        gl.uniform2fv(uniforms.uRegion, regionOf(pyramid[0].image, w, h));
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, pyramid[0].image.texture);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, scene.texture);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.drawn ||= quality !== undefined;
        return { canvas: this.canvas, x: 0, y: this.canvas.height - h, width: w, height: h };
    }

    begin(target, w, h) {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.viewport(0, 0, ...regionOf(target, w, h));
        this.setState('opaque');
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }

    // Blurs the emission into ever smaller levels, then gathers their light in the first one.
    blur({ program, uniforms }, emission, levels, w, h, step) {
        const gl = this.gl;
        const pass = (source, target, x, y, gain) => {
            const [width, height] = regionOf(target, w, h);
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
            gl.viewport(0, 0, width, height);
            gl.bindTexture(gl.TEXTURE_2D, source.texture);
            gl.uniform2fv(uniforms.uRegion, regionOf(source, w, h));
            gl.uniform2f(uniforms.uStep, x / width, y / height);
            gl.uniform1f(uniforms.uGain, gain);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        };
        gl.useProgram(program);
        gl.uniform1i(uniforms.uImage, 0);
        gl.activeTexture(gl.TEXTURE0);
        this.setState('opaque');
        let source = emission;
        for (const { image, half } of levels) {
            pass(source, half, step, 0, 1);
            pass(half, image, 0, step, 1);
            source = image;
        }
        this.setState('additive');
        for (let index = levels.length - 1; index > 0; index--) pass(levels[index].image, levels[index - 1].image, 0, 0, WIDE_LIGHT);
    }

    // The targets only grow; smaller items use their lower left part.
    allocate(w, h) {
        const gl = this.gl;
        this.targets?.scope.dispose();
        this.canvas.width = Math.max(w, this.canvas.width);
        this.canvas.height = Math.max(h, this.canvas.height);
        const scope = this.createScope();
        const createTarget = (level, format, { depth = false, samples = 0 } = {}) => {
            const target = { level, framebuffer: scope.create('Framebuffer') };
            const [width, height] = regionOf(target, this.canvas.width, this.canvas.height);
            const attach = (attachment, storage) => {
                const renderbuffer = scope.create('Renderbuffer');
                gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
                gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl[storage], width, height);
                gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, renderbuffer);
            };
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
            if (samples) attach(gl.COLOR_ATTACHMENT0, format);
            else {
                target.texture = scope.texture(format, width, height, 'LINEAR');
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture, 0);
            }
            if (depth) attach(gl.DEPTH_ATTACHMENT, 'DEPTH_COMPONENT24');
            if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && !this.lost) {
                this.failed = true;
                const error = new StageError(`A ${format} render target is not supported.`);
                console.warn('3D views are unavailable:', error);
                throw error;
            }
            return target;
        };
        // Half floats keep light above 1, which gives a white core with a colored skirt.
        const light = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')
            ? 'RGBA16F' : 'RGBA8';
        this.targets = {
            scope,
            multisample: createTarget(0, 'RGBA8', { depth: true, samples: 4 }),
            scene: createTarget(0, 'RGBA8'),
            emission: createTarget(1, light, { depth: true }),
            pyramid: Array.from({ length: BLOOM_LEVELS }, (_, index) => ({
                half: createTarget(index + 1, light), image: createTarget(index + 1, light)
            }))
        };
    }

    // Gives the context back to the browser together with everything in it.
    dispose() {
        this.canvas.removeEventListener('webglcontextlost', this.onLost);
        this.canvas.removeEventListener('webglcontextrestored', this.onRestored);
        this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
    }
}

// A line may start after a space or at a Japanese or Chinese character, but not with closing punctuation
// or a small kana, and no line ends with an opening bracket.
const LINE_BREAK = /(?<![「『（“])(?:(?<=[ \p{sc=Han}\p{sc=Hira}\p{sc=Kana}。、，」』）”])|(?=[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}「『（“]))(?![ 。、，．：；！？」』）”.,:;!?>ーぁぃぅぇぉっゃゅょァィゥェォッャュョ])/u;

// Centers the text over several lines, in a smaller font when the canvas is too low for it.
function fillWrappedText(context, text, maxSize, minSize) {
    const { width, height } = context.canvas;
    const maxWidth = width * .92;
    let size = maxSize, lines, lineHeight;
    for (;;) {
        context.font = `${size}px sans-serif`;
        lines = [''];
        for (const part of text.split(LINE_BREAK)) {
            const joined = lines.at(-1) + part;
            if (lines.at(-1) && context.measureText(joined.trimEnd()).width > maxWidth) lines.push(part);
            else lines[lines.length - 1] = joined;
        }
        lineHeight = size * 1.35;
        if (lines.length * lineHeight <= height || size <= minSize) break;
        size = Math.max(minSize, size - 1);
    }
    // A block that is still too tall starts at the top, so that the beginning stays visible.
    const top = Math.max(0, (height - lines.length * lineHeight) / 2);
    lines.forEach((line, index) => context.fillText(line.trimEnd(), width / 2, top + (index + .5) * lineHeight, maxWidth));
}

// The item draws itself in place of the 3D view when `render` returned null without a lost context.
export function drawUnavailable(context, color, scale) {
    const desktop = Boolean(window.electronAPI);
    const key = desktop ? 'visualizer.drumsUnavailableDesktop' : 'visualizer.drumsUnavailable';
    const translated = window.uiManager?.t?.(key);
    const message = translated && translated !== key ? translated : desktop
        ? '3D view is unavailable. Turn on "Use hardware acceleration" in Settings > Config..., then restart EffeTune.'
        : '3D view is unavailable. Enable hardware acceleration in your browser and reopen this view.';
    const maxSize = Math.max(10, 13 * scale);
    context.save();
    // The message stays readable in a flipped item.
    context.resetTransform();
    context.fillStyle = color;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.direction = /\p{sc=Arabic}/u.test(message) ? 'rtl' : 'ltr';
    fillWrappedText(context, message, maxSize, Math.min(maxSize, 10 * (window.devicePixelRatio || 1)));
    context.restore();
}
