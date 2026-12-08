import { t } from '../measurement/i18n.js';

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
function row(host, name, input) {
    const wrapper = element('div', null, 'parameter-row');
    const caption = element('label', name);
    input.id = 'field-' + ++controlId;
    caption.htmlFor = input.id;
    wrapper.append(caption, input);
    host.append(wrapper);
    return wrapper;
}

export function select(host, name, options, value, change) {
    const input = choices(element('select'), options, value);
    row(host, name, input);
    input.onchange = () => change(input.value);
    return input;
}

export function number(host, name, value, change, { min, max, step = .01, slider = false } = {}) {
    const input = element('input');
    input.type = 'number';
    input.value = Number.isFinite(value) ? Number(value.toFixed(3)) : '';
    input.step = step;
    if (min != null) input.min = min;
    if (max != null) input.max = max;
    const wrapper = row(host, name, input);
    let range;
    if (slider && min != null && max != null) {
        range = element('input');
        Object.assign(range, { type: 'range', min, max, step, value: input.value });
        range.setAttribute('aria-label', name);
        wrapper.insertBefore(range, input);
        range.oninput = () => { input.value = range.value; };
        range.onchange = () => change(Number(range.value));
    }
    input.onchange = () => {
        if (!Number.isFinite(input.valueAsNumber) || !input.reportValidity()) return;
        if (range) range.value = input.value;
        change(input.valueAsNumber);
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

export function dialog(title, build) {
    const popup = byId('dialog');
    const form = byId('dialog-form');
    form.replaceChildren(element('h2', title));
    form.onsubmit = event => event.preventDefault();
    build(form, () => popup.close());
    if (!popup.open) popup.showModal();
}

export function lengthField(host, project, key, metres, change, options = {}) {
    const unit = project.unit === 'in' ? 'in' : 'cm';
    const factor = unit === 'in' ? 1 / .0254 : 100;
    const limits = { step: 'any', ...options };
    for (const limit of ['min', 'max']) if (limits[limit] != null) limits[limit] *= factor;
    return number(host, label(key) + ' (' + unit + ')', metres * factor, v => change(v / factor), limits);
}

export function objectName(project, object) {
    const index = project.objects.indexOf(object) + 1;
    const name = label(object.subtype || object.type);
    return index + '. ' + name + (object.channel ? ' · ' + label(object.channel) : '');
}

export function wizard(project, onFinish) {
    const room = project?.room;
    const base = room?.solids[0];
    const xs = base?.vertices.map(p => p.x) || [];
    const ys = base?.vertices.map(p => p.y) || [];
    const data = {
        type: room?.type || 'living', construction: room?.construction || 'unknown', roof: 'flat',
        width: xs.length ? Math.max(...xs) - Math.min(...xs) : 4,
        depth: ys.length ? Math.max(...ys) - Math.min(...ys) : 5,
        height: base?.tops[0]?.height || 2.5, lowHeight: 2.3, highHeight: 3.2, connected: false
    };
    const unit = project || { unit: 'cm' };
    const step = page => dialog((page + 1) + '/3 · ' + label(['dimensions','connected','construction'][page]), (form, close) => {
        if (page === 0) {
            select(form, label('roomType'), ['living','dedicated'], data.type, value => { data.type = value; });
            select(form, label('roof'), ['flat','shed','gable','hip','attic'], data.roof, value => { data.roof = value; step(0); });
            for (const key of ['width','depth', ...(data.roof === 'flat' ? ['height'] : ['lowHeight','highHeight'])]) {
                lengthField(form, unit, key, data[key], v => { data[key] = v; }, { min: .2, max: 100 });
            }
        } else if (page === 1) {
            select(form, label('connected'), ['no','yes'], data.connected ? 'yes' : 'no', value => { data.connected = value === 'yes'; });
        } else {
            select(form, label('construction'), ['unknown','light','masonry'], data.construction, value => { data.construction = value; });
        }
        const next = button(page < 2 ? 'next' : project ? 'replace' : 'create', () => {
            if (!form.reportValidity()) return;
            if (page < 2) step(page + 1);
            else { close(); onFinish(data); }
        }, { className:'primary' });
        actions(form, button('cancel', close), ...(page ? [button('previous', () => step(page - 1))] : []), next);
    });
    step(0);
}
