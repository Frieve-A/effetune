import { isActive } from './placement.js';
import { add, dot, scale, sub } from './geometry.js';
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

const vertexSource = `
attribute vec4 clip, surface;
attribute vec3 position, normal, tint;
varying vec4 detail;
varying vec3 world, axis, color;
void main() {
    gl_Position = clip;
    color = tint;
    detail = surface;
    world = position;
    axis = normal;
}`;

// Surface coordinates are in metres so patterns stay fixed during orbit and zoom.
const fragmentSource = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec4 detail;
varying vec3 world, axis, color;
uniform vec3 eye, low, high;
uniform sampler2D shadows;

float hash(vec2 p) {
    vec3 q = fract(p.xyx * vec3(.1031, .1030, .0973));
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
    vec2 i = floor(p), f = smoothstep(0., 1., fract(p));
    return mix(mix(hash(i), hash(i+vec2(1,0)), f.x),
               mix(hash(i+vec2(0,1)), hash(i+1.), f.x), f.y);
}
float joint(vec2 p) {
    vec2 d = abs(fract(p)-.5);
    return smoothstep(.477, .5, max(d.x,d.y));
}
float timber(vec2 p) {
    float row = floor(p.x/.16);
    vec2 board = vec2(p.x/.16, p.y/1.35 + hash(vec2(row,3.)));
    float grain = p.x*155. + 3.*noise(p*vec2(9.,1.7));
    return .83 + .24*hash(floor(board)) + .11*noise(vec2(grain,p.y*3.))
        - .16*joint(board);
}
vec3 driver(vec2 p, vec3 base) {
    float r = length(p);
    if (r > 1.) return base;
    float shine = dot(p,vec2(.45,.89));
    float light = .12 + .10*shine + .09*r;
    if (r < .34) light = .12 + .48*pow(max(0.,1.-length(p-vec2(.08,.14))*3.),2.);
    if (r > .72) light = .065 + .13*max(0.,1.-abs(r-.80)*13.);
    if (r > .91) light = .35 + .30*shine;
    return vec3(.85,.93,1.)*light;
}
void main() {
    vec3 n = normalize(axis), v = normalize(eye-world);
    vec3 light = normalize(vec3(-.52,.38,.86));
    vec3 base = color.rgb;
    vec2 uv = detail.xy;
    float kind = floor(detail.z+.5);
    float grit = hash(gl_FragCoord.xy)-.5;
    float diffuse = max(0.,dot(n,light));
    float spec = max(0.,dot(n,normalize(light+v)));
    vec3 result;
    float opacity = 1.;
    if (kind == 18. || kind == 19.) {
        // Opening coordinates stay continuous across separately clipped wall pieces.
        vec2 edge = min(uv,1.-uv)*vec2(1.,detail.w);
        float border = min(edge.x,edge.y);
        if (kind == 18.) {
            float sky = smoothstep(-.65,.55,reflect(-v,n).z+.35*(uv.y-.5));
            float streak = abs(uv.x-.32*uv.y-.22);
            result = mix(vec3(.27,.44,.53),vec3(.78,.91,.98),sky);
            result += .09*(1.-smoothstep(.0,.14,streak))+.13*pow(1.-abs(dot(v,n)),3.);
            if (detail.w<1.25) border = min(border,abs(uv.x-.5)+.013);
            result *= .72+.28*smoothstep(.02,.08,border);
            if (border<.031) result = border<.024 ? vec3(.76,.79,.8)*(.78+.3*diffuse) : vec3(.14,.19,.22);
        } else {
            float grain = noise(vec2(uv.x*85.,uv.y*detail.w*3.));
            result = vec3(.67,.43,.26)*(.69+.17*grain+.34*diffuse);
            if (border<.065) result *= border<.052 ? .68 : .23;
            if (abs(border-.15)<.009) result *= .56;
            vec2 handle = (uv-vec2(.84,.49))*vec2(1.,detail.w);
            if (length(handle)<.045 || (handle.x>-.13 && handle.x<.016 && abs(handle.y)<.015))
                result = vec3(.95,.78,.46)*(.72+.28*smoothstep(-.015,.015,handle.y));
        }
    } else if (kind >= 10.) {
        vec3 d = min(world-low,high-world);
        vec3 gaps = max(vec3(0.),d) + abs(n)*5.;
        float edge = min(gaps.x,min(gaps.y,gaps.z));
        float occlusion = 1.-.32*exp(-edge*5.)-.24*exp(-edge*40.);
        float h = world.z-low.z, top = high.z-world.z;
        vec3 finish = vec3(.33,.40,.49);
        if (kind == 11.) finish = vec3(.63,.45,.31)*timber(uv);
        if (kind == 12.) finish = vec3(.31,.36,.40)*(.86+.26*noise(uv*3.));
        if (kind == 13.) finish = vec3(.30,.34,.40)+.09*grit;
        if (kind == 14.) finish = vec3(.38,.55,.63)+.17*noise(uv*.9);
        if (kind == 15.) {
            vec2 brick = uv/vec2(.30,.095);
            brick.x += .5*mod(floor(brick.y),2.);
            finish = mix(vec3(.54,.30,.23)*(.75+.4*hash(floor(brick))),vec3(.55),joint(brick));
        }
        if (kind == 16.) finish = vec3(.52,.56,.60)*(1.-.30*joint(uv/.45));
        if (kind == 17.) finish = vec3(.28,.33,.41)*(.82+.18*sin(uv.x*70.));
        if (detail.w > .5) finish = mix(finish,base,.65);
        result = finish*(.68+.24*diffuse+.15*n.z);
        if (abs(n.z)<.1) {
            // Soft grazing light along the upper wall, with a recessed skirting line.
            float x = fract(uv.x/1.65)-.5;
            float wash = exp(-x*x*7./(.12+top)-top*.95);
            result += vec3(.55,.38,.22)*wash + vec3(.18,.13,.09)*exp(-top*6.);
            result += vec3(.19,.11,.05)*exp(-h*3.);
            if (h<.085) result *= .52;
            result += vec3(.56,.36,.18)*exp(-abs(h-.085)*110.);
        }
        if (n.z>.65) {
            vec2 st = (world.xy-low.xy)/max(high.xy-low.xy,vec2(.001));
            float shadow = texture2D(shadows,st).a;
            // Broad reflections of the wall lights on polished finishes.
            if (kind==11. || kind==14. || kind==16.) {
                vec2 ray = -v.xy/max(v.z,.01);
                vec2 wall = mix(low.xy,high.xy,step(vec2(0.),ray));
                vec2 travel = abs(wall-world.xy)/max(abs(ray),vec2(.001));
                float t = min(travel.x,travel.y);
                vec2 hit = world.xy + ray*t - low.xy;
                float x = fract((travel.x<travel.y?hit.y:hit.x)/1.65)-.5;
                float gloss = exp(-x*x*14.-abs(top-t)*.9)*smoothstep(0.,.85,abs(travel.x-travel.y));
                result += vec3(.32,.22,.12)*gloss + vec3(.25,.22,.19)*pow(spec,9.);
            }
            result += vec3(.28,.17,.08)*exp(-edge*4.);
            result *= 1.-.84*shadow;
        }
        result = result*occlusion + .024*grit;
    } else {
        float rim = pow(max(0.,1.-abs(dot(v,n))),3.);
        result = base*(.53+.55*diffuse+.16*n.z)+.12*rim+.16*pow(spec,24.);
        if (kind == 1.) {
            result = mix(result,vec3(.19,.31,.40)*(.52+diffuse+.21*n.z),detail.w);
            result += .055*grit + .14*rim;
        }
        if (kind == 4.) {
            vec2 centered = uv-vec2(0.,detail.w*.5);
            float border = min(.5-abs(centered.x), detail.w*.5-abs(centered.y));
            float stripe = smoothstep(.38,.5,abs(fract((abs(centered.x)+abs(centered.y))*6.)-.5));
            result = mix(vec3(.17,.28,.29),base,.15) + stripe*.064 + grit*.10;
            if (abs(border-.035)<.007 || abs(border-.06)<.003) result += vec3(.52,.42,.29);
            result *= 1.-.84*texture2D(shadows,(world.xy-low.xy)/max(high.xy-low.xy,vec2(.001))).a;
        }
        if (kind == 7.) {
            vec2 grain = abs(n.z)>.5 ? world.xy : vec2(world.x+world.y,world.z);
            result *= timber(grain);
        }
        if (kind == 8.) {
            float sheen = smoothstep(-.86,-.24,reflect(-v,n).z);
            result = base + vec3(.09,.15,.21)*sheen + .16*rim + .42*pow(spec,60.);
        }
        if (kind == 5.) result = vec3(.67,.46,.29)*(.54+.56*diffuse+.08*grit);
        if (kind == 6.) result = vec3(.21,.36,.34)*(.51+.58*diffuse+.14*grit);
        if (kind == 9.) {
            float fold = cos(uv.x*16.*6.283185);
            float hem = min(.5-abs(uv.x),min(uv.y,detail.w-uv.y));
            result = vec3(.71,.79,.77)*(.82+.15*fold+.08*grit);
            opacity = hem<.016 ? .82 : .42+.14*fold;
        }
        if (kind == 2. || kind == 3.) {
            result = .18*base + vec3(.055,.065,.08);
            if (kind == 2.) {
                result = driver((uv-vec2(0.,.35*detail.w))/min(.34,.25*detail.w),result);
                result = driver((uv-vec2(0.,.75*detail.w))/min(.18,.12*detail.w),result);
            } else result = driver((uv-vec2(0.,.5*detail.w))/min(.41,.41*detail.w),result);
            if (abs(uv.x)>.45 || uv.y<.045 || uv.y>detail.w-.045) result = base;
        }
    }
    gl_FragColor = vec4(result,opacity);
}`;

// detail.xy stores the local coordinates, z the shader material, and w its parameter.
const objectFinishes = { diffuser:5, curtain:6, oak:7, glass:8 };
const fronts = { speaker:2, subwoofer:3, rug:4, curtain:9 };
const finishes = { wood:11, plywood:11, concrete:12, carpet:13, glass:14, brick:15, tile:16, curtain:17, thinCurtain:17 };
const xyz = p => [p.x,p.y,p.z];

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
        const v = shader(gl, gl.VERTEX_SHADER, vertexSource);
        const f = shader(gl, gl.FRAGMENT_SHADER, fragmentSource);
        this.program = gl.createProgram();
        gl.attachShader(this.program, v); gl.attachShader(this.program, f); gl.linkProgram(this.program);
        gl.deleteShader(v); gl.deleteShader(f);
        if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(this.program));
        this.buffer = gl.createBuffer();
        this.attributes = Object.entries({clip:4,tint:3,surface:4,position:3,normal:3})
            .map(([name,size])=>[gl.getAttribLocation(this.program,name),size]);
        for(const name of ['eye','low','high'])this[name]=gl.getUniformLocation(this.program,name);
        this.shadowTexture=gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D,this.shadowTexture);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
        const canvas=document.createElement('canvas');
        canvas.width=canvas.height=512;
        this.shadowContext=canvas.getContext('2d');
        this.shadowKey=null;
    }
    // One top-down opacity map for the whole room. Reuse it while only the camera moves.
    updateShadows(bounds, entries) {
        const {min,max}=bounds;
        const casters=entries.filter(e=>['speaker','subwoofer','furniture'].includes(e.object.type) && isActive(e.placement));
        const key=JSON.stringify([bounds,casters.map(({pose,object})=>[pose,object.subtype,object.width,object.depth,object.height])]);
        if(key===this.shadowKey)return;
        const gl=this.gl, ctx=this.shadowContext, size=ctx.canvas.width;
        ctx.clearRect(0,0,size,size);
        const sx=size/(max.x-min.x),sy=size/(max.y-min.y);
        for(const {corners,faces} of casters) {
            const heights=corners.map(p=>p.z), bottom=Math.min(...heights);
            const gap=Math.max(0,bottom-min.z), h=Math.max(...heights)-bottom;
            for(const contact of [false,true]){
                const offset=contact?0:h*.23+gap*.4;
                ctx.save();
                ctx.scale(sx,sy);
                ctx.translate(offset-min.x,-offset*.7-min.y);
                ctx.globalAlpha=contact ? .78/(1+gap*5) : .57;
                ctx.filter='blur('+Math.min(48,(contact ? .055+gap*.16 : .091+gap*.08)*Math.min(sx,sy))+'px)';
                ctx.beginPath();
                for(const {normal,vertices} of faces) {
                    if(normal.z<=0)continue;
                    ctx.moveTo(vertices[0].x,vertices[0].y);
                    for(const v of vertices.slice(1))ctx.lineTo(v.x,v.y);
                    ctx.closePath();
                }
                ctx.fill();
                ctx.restore();
            }
        }
        gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,ctx.canvas);
        this.shadowKey=key;
    }
    render(projection, surfaces, scene) {
        const gl = this.gl;
        if (!this.program || !gl || gl.isContextLost()) return;
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        gl.useProgram(this.program);
        const {bounds}=scene.geometry;
        gl.uniform3fv(this.eye,xyz(projection.eye));
        gl.uniform3fv(this.low,xyz(bounds.min));
        gl.uniform3fv(this.high,xyz(bounds.max));
        this.updateShadows(bounds,scene.entries);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
        const stride=this.attributes.reduce((sum,[,size])=>sum+size,0);
        let offset=0;
        for(const [attr,size] of this.attributes){
            gl.enableVertexAttribArray(attr);
            gl.vertexAttribPointer(attr,size,gl.FLOAT,false,stride*4,offset*4);
            offset+=size;
        }
        // Give the cut edges a solid reveal without moving the editable interior.
        const planes=new Map(scene.geometry.faces.map(face=>[face.id,face]));
        const reveals=[], thickness=.085;
        for(const edge of scene.geometry.edges){
            const [a,b]=edge.faces.map(id=>planes.get(id));
            if(nearFace(a,projection)===nearFace(b,projection))continue;
            const [inside,cut]=nearFace(a,projection)?[b,a]:[a,b];
            const offset=scale(inside.normal,thickness);
            reveals.push({face:{vertices:[edge.a,edge.b,add(edge.b,offset),add(edge.a,offset)],normal:cut.normal},rim:true});
        }
        for(const {point,faces} of scene.geometry.corners){
            const adjacent=faces.map(id=>planes.get(id));
            const visible=adjacent.filter(f=>!nearFace(f,projection));
            if(visible.length!==2 || faces.length!==3)continue;
            const [a,b]=visible.map(f=>scale(f.normal,thickness));
            const normal=adjacent.find(f=>nearFace(f,projection)).normal;
            reveals.push({face:{vertices:[point,add(point,a),add(point,add(a,b)),add(point,b)],normal},rim:true});
        }
        const data=[],transparent=[];
        for (const {face,color,shell,material,highlight,front,fabric,normals,rim,slat,opening} of surfaces.concat(reveals)) {
            if(shell && nearFace(face,projection))continue;
            const rgb=rim?[.38,.45,.53]:colorChannels(color);
            const normal=shell||opening?scale(face.normal,-1):face.normal;
            const kind=objectFinishes[slat] || (fabric?1:0);
            const surface=[0,0,kind,fabric==='sofa'?1:0];
            const points=face.vertices.map((vertex,i)=>{
                let detail=surface;
                if(opening){
                    const {origin,u,v}=face.frame,delta=sub(vertex,origin);
                    detail=[.5+(dot(delta,u)-opening.u)/opening.width,.5+(dot(delta,v)-opening.v)/opening.height,
                        opening.type==='window'?18:19,opening.height/opening.width];
                }else if(shell){
                    const {origin,u,v}=face.frame, delta=sub(vertex,origin);
                    detail=[dot(delta,u),dot(delta,v),finishes[material]||10,highlight?1:0];
                }else if(front){
                    const {pose,object:{type,width,height}}=front, delta=sub(vertex,pose);
                    detail=[dot(delta,pose.axes[0])/width,dot(delta,pose.axes[2])/width,fronts[type],height/width];
                }
                return [...projection.clipCoordinates(vertex),...rgb,...detail,...xyz(vertex),...xyz(normals?.[i]||normal)];
            });
            const batch=front?.object.type==='curtain'?transparent:data;
            for (let i=1;i<points.length-1;i++)batch.push(...points[0],...points[i],...points[i+1]);
        }
        gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(data),gl.DYNAMIC_DRAW);
        gl.drawArrays(gl.TRIANGLES,0,data.length/stride);
        if(transparent.length){
            gl.enable(gl.BLEND);
            gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
            gl.depthMask(false);
            gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(transparent),gl.DYNAMIC_DRAW);
            gl.drawArrays(gl.TRIANGLES,0,transparent.length/stride);
            gl.depthMask(true);
            gl.disable(gl.BLEND);
        }
    }
    dispose() {
        const gl = this.gl;
        if (!gl) return;
        this.canvas.removeEventListener('webglcontextlost', this.lost);
        this.canvas.removeEventListener('webglcontextrestored', this.restored);
        gl.deleteTexture(this.shadowTexture); gl.deleteBuffer(this.buffer); gl.deleteProgram(this.program);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
}
