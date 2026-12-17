import { t } from '../measurement/i18n.js';
import { displayStep, displayText } from './display-values.js';
import { faceLabel } from './face-labels.js';
import { createProject, wallMeasurements } from './model.js';

export const label = (key, params) => t(key, params) || key;
export const byId = id => document.getElementById(id);
export function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
}

export function button(key, activate, options = {}) {
    const node = element('button', label(key), options.className);
    node.type = 'button';
    node.disabled = options.disabled || false;
    if (options.title) node.title = label(options.title);
    node.addEventListener('click', activate);
    return node;
}

let tabObserver;
export function setTabs(nav, buttons) {
    for (const tab of buttons) {
        const text = tab.lastChild;
        const words = text.data.split(' ');
        if (words.length < 2) continue;
        const split = Math.floor(words.length / 2);
        text.data = words.slice(0, split).join(' ') + ' ';
        tab.append(element('span', words.slice(split).join(' '), 'tab-end'));
    }
    tabObserver ??= new ResizeObserver(entries => requestAnimationFrame(() => {
        const range = document.createRange();
        for (const { target } of entries) {
            if (!target.clientWidth) continue;
            // Measure the single-line layout even when the previous width required two lines.
            target.classList.remove('two-lines');
            const wrap = Array.from(target.children).some(tab => {
                range.selectNodeContents(tab);
                const style = getComputedStyle(tab);
                const available = tab.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
                return Math.round(range.getBoundingClientRect().width) > available;
            });
            target.classList.toggle('two-lines', wrap);
        }
    }));
    tabObserver.unobserve(nav);
    nav.replaceChildren(...buttons);
    tabObserver.observe(nav);
}

export function infoTip(content, name='infoTip') {
    const wrapper=element('span',null,'info-tip');
    const panel=element('div',null,'info-tip-panel');
    panel.popover='auto';
    panel.append(content);
    const trigger=element('button','?');
    trigger.type='button';
    trigger.setAttribute('aria-label',label(name));
    trigger.popoverTargetElement=panel;
    panel.addEventListener('beforetoggle',event=>{
        if(event.newState!=='open')return;
        const rect=trigger.getBoundingClientRect();
        panel.style.left=Math.max(8,Math.min(rect.left,document.documentElement.clientWidth-304))+'px';
        if(rect.bottom>window.innerHeight/2) {
            panel.style.bottom=(window.innerHeight-rect.top+4)+'px';
            panel.style.top='auto';
        }else{
            panel.style.top=(rect.bottom+4)+'px';
            panel.style.bottom='auto';
        }
    });
    wrapper.append(trigger,panel);
    return wrapper;
}

export function choices(node, options, selected) {
    node.replaceChildren(...options.map(option => {
        const [value, name] = Array.isArray(option) ? option : [option, label(option)];
        const item = element('option', name);
        item.value = value;
        return item;
    }));
    node.value = selected ?? options[0]?.[0];
    return node;
}

let controlId = 0;
function row(host, name, input, help) {
    const wrapper = element('div', null, 'parameter-row');
    const caption = element('label', name);
    input.id = 'field-' + ++controlId;
    caption.htmlFor = input.id;
    if(help){
        const captionGroup=element('span',null,'parameter-caption');
        captionGroup.append(caption,infoTip(label(help)));
        wrapper.append(captionGroup,input);
    }else wrapper.append(caption,input);
    host.append(wrapper);
    return wrapper;
}

export function select(host, name, options, value, change, {help}={}) {
    const input = choices(element('select'), options, value);
    row(host, name, input, help);
    input.onchange = () => change(input.value);
    return input;
}

export function number(host, name, value, change, { min, max, quantity = 'length', slider = false } = {}) {
    const input = element('input');
    const format = value => displayText(quantity, value);
    const setLimits = formatter => {
        if (min != null) input.min = formatter(min);
        if (max != null) input.max = formatter(max);
    };
    input.type = 'number';
    input.value = Number.isFinite(value) ? format(value) : '';
    const step = displayStep(quantity);
    input.step = step;
    // The native step starts at min, so its displayed bounds must use the same precision.
    setLimits(format);
    input.oninput = () => { input.setCustomValidity(''); };
    const wrapper = row(host, name, input);
    let range;
    if (slider && min != null && max != null) {
        range = element('input');
        Object.assign(range, { type: 'range', min: input.min, max: input.max, step, value: input.value });
        range.setAttribute('aria-label', name);
        wrapper.insertBefore(range, input);
        range.oninput = () => {
            input.setCustomValidity('');
            input.value = format(Number(range.value));
        };
        range.onchange = () => change(Number(range.value));
    }
    input.onchange = () => {
        const value = input.valueAsNumber;
        if ((min != null && value < min) || (max != null && value > max)) {
            if (!input.validity.rangeUnderflow && !input.validity.rangeOverflow) {
                setLimits(String);
                const message = input.validationMessage;
                setLimits(format);
                input.setCustomValidity(message);
            }
            input.reportValidity();
            return;
        }
        if (!Number.isFinite(value)) {
            input.reportValidity();
            return;
        }
        input.value = format(value);
        if (range) range.value = input.value;
        change(value);
    };
    input.onkeydown = event => {
        if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
    };
    return input;
}

export function check(host, name, value, change) {
    const input = element('input');
    input.type = 'checkbox'; input.checked = value;
    row(host, name, input);
    input.onchange = () => change(input.checked);
    return input;
}

export function actions(host, ...nodes) {
    const group = element('div', null, 'actions');
    group.append(...nodes);
    host.append(group);
    return group;
}

export function dialog(title, build, onDismiss) {
    const popup = byId('dialog');
    const form = byId('dialog-form');
    const heading=element('h2',title);
    form.replaceChildren(heading);
    if(onDismiss){
        const header=element('header',null,'wizard-header');
        const close=button('close',onDismiss,{title:'close',className:'wizard-close'});
        close.setAttribute('aria-label',label('close'));
        close.textContent='✕';
        header.append(heading,close);
        form.prepend(header);
    }
    form.onsubmit = event => event.preventDefault();
    build(form, () => popup.close());
    if (!popup.open) popup.showModal();
}

export function lengthField(host, project, key, metres, change, {caption=label(key),...options} = {}) {
    const unit = project.unit === 'in' ? 'in' : 'cm';
    const factor = unit === 'in' ? 1 / .0254 : 100;
    const limits = { ...options };
    for (const limit of ['min', 'max']) if (limits[limit] != null) limits[limit] *= factor;
    return number(host, caption + ' (' + unit + ')', metres * factor, v => change(v / factor), limits);
}

export function objectName(project, object, placement = project.plan[object.id] ?? project.current[object.id]) {
    const index = project.objects.indexOf(object) + 1;
    const name = (index ? index + '. ' : '') + label(object.subtype || object.type) + (object.channel ? ' · ' + label(object.channel) : '');
    return object.type === 'trap' && placement?.faces?.length ? name + ' · ' + placement.faces.map(id => faceLabel(project,id,label)).join(' / ') : name;
}

function roomDiagram(form, data, fields, adjoining=false) {
    const svg = (tag, attributes) => {
        const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
        return node;
    };
    const drawing = svg('svg', { viewBox: '0 0 340 140', width: '100%', height: 140, role: 'img',
        'aria-label': label('topView') });
    const outline = svg('rect', { fill: 'none', stroke: 'currentColor' });
    const front = svg('line', { stroke: 'currentColor', 'stroke-width': 4 });
    const ceiling=svg('path',{fill:'none',stroke:'currentColor','stroke-width':2});
    const detail=svg('path',{fill:'none',stroke:'currentColor','stroke-width':2});
    const captions = ['speakerWall', 'width', 'depth'].map(key => {
        const text = svg('text', { fill: 'currentColor', 'font-size': 12, 'text-anchor': 'middle' });
        text.textContent = label(key);
        return text;
    });
    drawing.append(outline,front,ceiling,detail,...captions);
    form.append(drawing);
    const hint=element('small',null,'roof-hint');
    if(!adjoining)form.append(hint);
    const draw = () => {
        const factor=data.unit==='in'?.0254:.01;
        const value=key=>fields[key]?fields[key].valueAsNumber*factor:data[key];
        const width=value('width'),depth=value('depth');
        if (!(width > 0 && depth > 0)) return;
        const extraWidth=adjoining?Math.max(0,value('adjoiningWidth')||0):0;
        const extraDepth=adjoining?Math.max(0,value('adjoiningDepth')||0):0;
        const scale = Math.min((adjoining?260:178)/(width+extraWidth),96/Math.max(depth,extraDepth));
        const w=width*scale,h=depth*scale,extraW=extraWidth*scale,extraH=extraDepth*scale;
        const x=(adjoining?340-w-extraW:232-w)/2,y=(140-h)/2,midX=x+w/2,midY=y+h/2;
        for (const [key, value] of Object.entries({ x, y, width: w, height: h })) outline.setAttribute(key, value);
        for (const [key, value] of Object.entries({x1:x, x2:x+w, y1:y, y2:y})) front.setAttribute(key, value);
        captions[0].setAttribute('x',midX); captions[0].setAttribute('y', y - 6);
        captions[1].setAttribute('x',adjoining?x+w+extraW/2:midX); captions[1].setAttribute('y', y + h + 15);
        captions[2].setAttribute('transform', 'translate(' + (x - 8) + ' 70) rotate(-90)');
        ceiling.removeAttribute('stroke-dasharray');
        detail.setAttribute('d','');
        if(adjoining){
            const wingY=y+h-extraH;
            ceiling.setAttribute('d','M '+(x+w)+' '+wingY+' h '+extraW+' v '+extraH+' h '+(-extraW));
            captions[2].setAttribute('transform','translate('+(x+w+extraW+12)+' '+(wingY+extraH/2)+') rotate(-90)');
            return;
        }
        const parallel=data.roofDirection==='parallelWall';
        const roofHint=({flat:'roofHintFlat',shed:'roofHintShed',gable:'roofHintGable',hip:'roofHintHip',attic:'roofHintAttic'})[data.roof];
        hint.textContent=label(roofHint);
        drawing.setAttribute('aria-label',label('topView')+' · '+hint.textContent);
        if(data.roof==='flat'){ceiling.setAttribute('d','');return;}
        const line=(a,b,c,d)=>'M '+a+' '+b+' L '+c+' '+d;
        if(data.roof==='shed'){
            const arrow=parallel?line(midX,y+h*.75,midX,y+h*.28)+' m -6 7 l 6 -7 l 6 7':
                line(x+w*.75,midY,x+w*.28,midY)+' m 7 -6 l -7 6 l 7 6';
            ceiling.setAttribute('d',(parallel?line(x,y+h,x+w,y+h):line(x+w,y,x+w,y+h))+' '+arrow);
            detail.setAttribute('d','M 245 104 V 78 L 311 44 V 104 M 240 78 H 251 M 306 44 H 316');
        }else if(data.roof==='hip'){
            const inset=Math.min(w,h)/2;
            const a=w>=h?[x+inset,midY]:[midX,y+inset],b=w>=h?[x+w-inset,midY]:[midX,y+h-inset];
            const corners=w>=h?[[x,y],[x,y+h],[x+w,y],[x+w,y+h]]:[[x,y],[x+w,y],[x,y+h],[x+w,y+h]];
            ceiling.setAttribute('d',line(...a,...b)+' '+corners.map((corner,i)=>line(...corner,...(i<2?a:b))).join(' '));
            detail.setAttribute('d','M 245 104 V 78 L 278 44 L 311 78 V 104 M 240 78 H 251 M 272 44 H 284');
        }else{
            ceiling.setAttribute('stroke-dasharray','5 4');
            ceiling.setAttribute('d',parallel?line(x,midY,x+w,midY):line(midX,y,midX,y+h));
            detail.setAttribute('d',data.roof==='attic'?'M 245 104 V 78 L 267 44 H 289 L 311 78 V 104 M 240 78 H 251 M 272 44 H 284':
                'M 245 104 V 78 L 278 44 L 311 78 V 104 M 240 78 H 251 M 272 44 H 284');
        }
    };
    for(const field of Object.values(fields))field.addEventListener('input',draw);
    draw();
    return draw;
}

export function wizard(project, onFinish, {name = label('untitled'), first=false} = {}) {
    const room = project?.room;
    const base = room?.solids[0];
    const xs = base?.vertices.map(p => p.x) || [];
    const ys = base?.vertices.map(p => p.y) || [];
    const data = {
        name, unit:project?.unit||'cm', type: room?.type || 'living', construction: room?.construction || 'unknown', roof: 'flat',
        roofDirection: 'perpendicularWall', adjoiningWidth: 2, adjoiningDepth: 3,
        width: xs.length ? Math.max(...xs) - Math.min(...xs) : 4,
        depth: ys.length ? Math.max(...ys) - Math.min(...ys) : 5,
        height: base?.tops[0]?.height || 2.5, lowHeight: 2.3, highHeight: 3.2, connected: false
    };
    const pages=['dimensions','adjoiningSpace',project?'construction':'homeType',...(!project?['wizardCurrentLayout']:[])];
    const homes={unknown:'unknown',homeTimber:'light',homeConcrete:'masonry'};
    const popup = byId('dialog');
    const end = (finish,options=data) => {
        if (finish) {
            try {
                if (onFinish(options) === false) { step(0, 'invalidWizardDimensions'); return; }
            } catch (error) {
                if (!(error instanceof RangeError)) throw error;
                console.warn('Could not create the room geometry',error);
                step(0, 'invalidWizardDimensions');
                return;
            }
        }
        popup.oncancel = null;
        popup.close();
    };
    const dismiss=()=>end(false);
    popup.oncancel = event => { event.preventDefault(); dismiss(); };
    const step = (page,errorKey) => dialog((page + 1) + '/'+pages.length+' · ' + label(pages[page]), form => {
        if (errorKey) {
            const message=element('p',label(errorKey));
            message.setAttribute('role','alert');
            form.append(message);
        }
        if (page === 0) {
            if (!project) {
                const input = element('input');
                Object.assign(input, {type:'text', value:data.name, maxLength:128, required:true, autofocus:true});
                input.oninput = () => { data.name = input.value; };
                row(form, label('name'), input);
                select(form,label('unit'),['cm','in'],data.unit,value=>{data.unit=value;step(page);});
            }
            select(form,label('roomType'),['living','dedicated'],data.type,value=>{data.type=value;},{help:'roomUseHelp'});
            select(form, label('roof'), ['flat','shed','gable','hip','attic'], data.roof, value => { data.roof = value; step(0); });
            let redraw;
            if(['shed','gable','attic'].includes(data.roof))
                select(form,label('roofDirection'),['perpendicularWall','parallelWall'],data.roofDirection,
                    value=>{data.roofDirection=value;redraw();});
            form.append(element('p',label('roomDimensionsHint',{room:label('room'),addAir:label('addAir')}),'hint'));
            const fields = {};
            for (const key of ['width','depth', ...(data.roof === 'flat' ? ['height'] : ['lowHeight','highHeight'])]) {
                fields[key] = lengthField(form, data, key, data[key], v => { data[key] = v; }, { min: .2, max: 100 });
            }
            redraw=roomDiagram(form,data,fields);
        } else if (page === 1) {
            select(form, label('connected'), ['no','yes'], data.connected ? 'yes' : 'no', value => {
                data.connected = value === 'yes'; step(page);
            });
            if (data.connected){
                const fields={};
                for(const key of ['adjoiningWidth','adjoiningDepth']){
                    fields[key]=lengthField(form,data,key,data[key],v=>{data[key]=v;},{min:.2,max:100});
                }
                roomDiagram(form,data,fields,true);
            }
        }else if(page===2&&project){
            select(form, label('construction'), ['unknown','light','masonry'], data.construction, value => { data.construction = value; });
        }else if(page===2){
            select(form,label('homeType'),Object.keys(homes),Object.keys(homes).find(key=>homes[key]===data.construction),
                value=>{data.construction=homes[value];});
        }else{
            let preview;
            try{preview=createProject({...data,layoutDistances:null});}
            catch(error){if(!(error instanceof RangeError))throw error;step(0,'invalidWizardDimensions');return;}
            const layout=data.layoutDistances??={symmetry:true};
            check(form,label('symmetry'),layout.symmetry,enabled=>{layout.symmetry=enabled;step(page);});
            const fields=[['speaker','wizardLeftSpeaker','L']];
            if(!layout.symmetry)fields.push(['right','wizardRightSpeaker','R']);
            fields.push(['seat','mainSeat']);
            for(const [key,title,channel] of fields){
                const object=preview.objects.find(object=>channel?object.channel===channel:object.type==='seat');
                const refs=wallMeasurements(preview,'current',object),faces=refs.map(ref=>ref.faceId);
                if(layout[key]?.faces.join()!==faces.join())layout[key]={faces,distances:[]};
                const entry=layout[key];
                const group=element('section');
                group.setAttribute('aria-label',label(title));
                group.append(element('h3',label(title)));
                form.append(group);
                refs.forEach((ref,index)=>lengthField(group,data,null,
                    entry.distances[index]??ref.clearance,value=>{entry.distances[index]=value;},
                    {min:0,caption:faceLabel(preview,ref.faceId,label)}));
            }
        }
        const next = button(page < pages.length-1 ? 'next' : project ? 'replace' : 'create', () => {
            if (!form.reportValidity()) return;
            if (page===0&&data.roof!=='flat'&&data.highHeight<=data.lowHeight){step(0,'invalidWizardDimensions');return;}
            if (page < pages.length-1) step(page + 1);
            else end(true);
        }, { className:'primary' });
        const skip=!project&&page===3?button('wizardSkipLayout',()=>{delete data.layoutDistances;end(true);}):null;
        actions(form,first?button('startDefaultRoom',()=>end(true,null)):button('cancel',dismiss),...(page?[button('previous',()=>step(page-1))]:[]),
            ...(skip?[skip]:[]),next);
    },dismiss);
    step(0);
}
