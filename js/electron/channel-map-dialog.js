// Choose which channels of the open audio device each pipeline channel uses.
// A map lists zero-based device channels in pipeline order; no map means the first channels.
const firstChannels = count => Array.from({length:count}, (_, channel) => channel);
const isFirstChannels = map => map.every((channel, index) => channel === index);

export function channelMapSummary({direction, map, rows, t}) {
  const channels = Array.from({length:Math.max(rows, 0)}, (_, row) => map ? map[row] ?? null : row);
  if (direction === 'input') while (channels.at(-1) === null) channels.pop();
  return channels.length ? t(`dialog.audioConfig.channels.${direction}`,
    {channels:channels.map(channel => channel === null ? '–' : channel + 1).join(', ')}) : '';
}

// Resolves to {map} (undefined for the first channels), or to null when the user cancels.
export function openChannelMapDialog({direction, physical, rows, map, appAudioNeedsFirstOutputs = false, t}) {
  const previousFocus = document.activeElement;
  const automatic = firstChannels(rows);
  let current = map ? map.slice(0, rows) : automatic;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="audio-config-dialog channel-map-dialog" role="dialog" aria-modal="true" aria-labelledby="channel-map-title">
      <h2 id="channel-map-title">${t(`dialog.audioConfig.channels.${direction}Title`)}</h2>
      <div class="audio-config-content">
        <div class="device-section" id="channel-map-rows"></div>
        <div class="device-help" id="channel-map-app-audio" role="status"></div>
      </div>
      <div class="dialog-buttons">
        <button type="button" id="channel-map-reset">${t('dialog.audioConfig.channels.reset')}</button>
        <button type="button" id="channel-map-cancel">${t('dialog.audioConfig.cancel')}</button>
        <button type="button" id="channel-map-ok">${t('dialog.audioConfig.channels.ok')}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const byId = id => document.getElementById('channel-map-' + id);

  const channelName = channel => {
    const label = t(`dialog.audioConfig.channels.${direction}`, {channels:channel + 1});
    if (channel >= physical.count) return t('dialog.audioConfig.channels.missing', {channel:label});
    return physical.names?.[channel] ? `${label} – ${physical.names[channel]}` : label;
  };
  const selects = automatic.map(row => {
    const line = document.createElement('div');
    line.className = 'channel-map-row';
    const label = document.createElement('label');
    const select = document.createElement('select');
    select.id = 'channel-map-select-' + row;
    label.htmlFor = select.id;
    label.textContent = `Ch ${row + 1}`;
    line.append(label, select);
    byId('rows').appendChild(line);
    select.addEventListener('change', () => { assign(row, select.value); render(); });
    return select;
  });

  function assign(row, value) {
    if (value === '') {
      current = current.slice(0, row);
      return;
    }
    const channel = Number(value);
    const other = current.indexOf(channel);
    // Choosing a channel already in use swaps the two assignments.
    if (other >= 0 && row < current.length) current[other] = current[row];
    else if (other >= 0) return;
    current[row] = channel;
  }

  function render() {
    selects.forEach((select, row) => {
      const channels = firstChannels(physical.count);
      if (current[row] >= physical.count) channels.push(current[row]);
      const options = channels.map(channel => ({value:String(channel), label:channelName(channel),
        disabled:row >= current.length && current.includes(channel)}));
      // Assigned channels stay contiguous, so only the last one can be cleared.
      if (row > 0) options.unshift({value:'', label:t('dialog.audioConfig.channels.unused'), disabled:row < current.length - 1});
      select.replaceChildren(...options.map(({value, label, disabled}) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        option.disabled = disabled;
        return option;
      }));
      select.value = String(current[row] ?? '');
      select.disabled = row > current.length;
    });
    byId('ok').disabled = current.some(channel => channel >= physical.count);
    byId('app-audio').textContent = appAudioNeedsFirstOutputs && (current.length !== 2 || !isFirstChannels(current))
      ? t('dialog.audioConfig.channels.appAudio') : '';
  }

  return new Promise(resolve => {
    const close = result => {
      document.removeEventListener('keydown', handleKeydown, true);
      overlay.remove();
      previousFocus?.focus?.();
      resolve(result);
    };
    const handleKeydown = event => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(null);
      } else if (event.key === 'Enter') {
        // Enter must not apply the settings dialog behind this one.
        event.stopPropagation();
      } else if (event.key === 'Tab') {
        const controls = [...overlay.querySelectorAll('select, button')].filter(control => !control.disabled);
        const index = controls.indexOf(document.activeElement);
        if (index < 0 || index === (event.shiftKey ? 0 : controls.length - 1)) {
          event.preventDefault();
          controls.at(event.shiftKey ? -1 : 0).focus();
        }
      }
    };
    document.addEventListener('keydown', handleKeydown, true);
    byId('reset').addEventListener('click', () => { current = [...automatic]; render(); });
    byId('cancel').addEventListener('click', () => close(null));
    byId('ok').addEventListener('click', () => close({
      map:current.length === rows && isFirstChannels(current) ? undefined : current}));
    render();
    selects[0].focus();
  });
}
