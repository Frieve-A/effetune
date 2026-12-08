import { dot } from './geometry.js';
import { nearFace } from './view-geometry.js';

let supported;
export function hasWebGL() {
    if (supported === undefined) {
        const context = document.createElement('canvas').getContext('webgl');
        supported = Boolean(context);
        context?.getExtension('WEBGL_lose_context')?.loseContext();
    }
    return supported;
}

function shader(gl, kind, source) {
    const id = gl.createShader(kind);
    gl.shaderSource(id, source);
    gl.compileShader(id);
    if (!gl.getShaderParameter(id, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(id));
    return id;
}
const colorChannels = color => {
    if (color.startsWith('#')) return [1,3,5].map(i=>parseInt(color.slice(i,i+2),16)/255);
    const [r, g, b] = color.match(/[\d.]+/g)?.map(Number) || [0, 0, 0];
    return [r / 255, g / 255, b / 255];
};

export class RoomGL {
    constructor(canvas, onChange) {
        this.canvas = canvas;
        this.gl = canvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: false });
        if (!this.gl) return;
        this.lost = e => { e.preventDefault(); this.program = null; onChange(); };
        this.restored = () => { this.init(); onChange(); };
        canvas.addEventListener('webglcontextlost', this.lost);
        canvas.addEventListener('webglcontextrestored', this.restored);
        this.init();
    }
    init() {
        const gl = this.gl;
        const v = shader(gl, gl.VERTEX_SHADER,
            'attribute vec4 p; attribute vec4 color; varying vec4 c; void main(){ c=color; gl_Position=p; }');
        const f = shader(gl, gl.FRAGMENT_SHADER,
            'precision mediump float; varying vec4 c; void main(){ gl_FragColor=c; }');
        this.program = gl.createProgram();
        gl.attachShader(this.program, v); gl.attachShader(this.program, f); gl.linkProgram(this.program);
        gl.deleteShader(v); gl.deleteShader(f);
        if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(this.program));
        this.buffer = gl.createBuffer();
        this.attributes = ['p', 'color'].map(name => gl.getAttribLocation(this.program, name));
    }
    render(projection, surfaces) {
        const gl = this.gl;
        if (!this.program || !gl || gl.isContextLost()) return;
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST); gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.useProgram(this.program);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
        this.attributes.forEach((attr, i) => {
            gl.enableVertexAttribArray(attr);
            gl.vertexAttribPointer(attr, 4, gl.FLOAT, false, 32, 16 * i);
        });
        const translucent = [], opaque = [];
        for (const entry of surfaces) {
            const transparent = entry.shell && nearFace(entry.face, projection);
            const group = transparent ? translucent : opaque;
            const { face, color } = entry;
            const rgb = colorChannels(color), shade = 0.75 + 0.24 * Math.abs(dot(face.normal, { x: 0.36, y: -0.48, z: 0.8 }));
            const col = rgb.map(x => x * shade);
            const points = face.vertices.map(vertex => {
                const p = projection.project(vertex), w = p.depth / projection.depth;
                // Preserve perspective-correct interpolation and a monotonic hardware depth value.
                return [(p.x * 2 / projection.width - 1) * w, (1 - p.y * 2 / projection.height) * w,
                    w - 0.4, w, ...col, transparent ? 0.09 : 1];
            });
            for (let i = 1; i < points.length - 1; i++) group.push(...points[0], ...points[i], ...points[i + 1]);
        }
        const draw = (data, depthWrite) => {
            if (!data.length) return;
            gl.depthMask(depthWrite);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.DYNAMIC_DRAW);
            gl.drawArrays(gl.TRIANGLES, 0, data.length / 8);
        };
        draw(opaque, true); draw(translucent, false); gl.depthMask(true);
    }
    dispose() {
        const gl = this.gl;
        if (!gl) return;
        this.canvas.removeEventListener('webglcontextlost', this.lost);
        this.canvas.removeEventListener('webglcontextrestored', this.restored);
        gl.deleteBuffer(this.buffer); gl.deleteProgram(this.program);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
}
