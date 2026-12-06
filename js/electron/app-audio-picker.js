import { APP_AUDIO_INPUT_DEVICE_ID } from '../audio/audio-device-constants.js';

export function bindAppAudioPicker({input, output, manager, t, replaceOptions}) {
  const capture = manager.appAudio;
  const section = document.getElementById('app-audio-picker');
  const select = document.getElementById('app-audio-target');
  const refresh = document.getElementById('app-audio-refresh');
  const stop = document.getElementById('app-audio-stop');
  const help = document.getElementById('app-audio-help');
  const label = (key, params) => t('dialog.audioConfig.appAudio.' + key, params);
  let revision = 0;
  let apps = [];
  let needsReselect = false;
  const selected = () => apps.find(app => app.token === select.value);
  const showOptions = () => replaceOptions(select,[{deviceId:'',label:(capture.hasSelection || capture.busy) && capture.name || label('choose')},
    ...apps.map(app => ({deviceId:app.token,label:app.name + ' → ' + app.outputName}))],'');
  const render = () => {
    section.hidden = input.value !== APP_AUDIO_INPUT_DEVICE_ID;
    if (section.hidden) return;
    const app = selected();
    const localOff = manager._networkOutputLocalDelay?.localEnabled === false;
    select.disabled = refresh.disabled = capture.state === 'stopping' || capture.reason === 'stopUnconfirmed' || localOff;
    stop.hidden = !capture.busy && !capture.hasSelection;
    stop.disabled = capture.state === 'stopping';
    stop.textContent = label(capture.state === 'preparing' ? 'cancel' : 'stop');
    if (localOff) {
      select.value = '';
      apps = [];
    }
    help.textContent = localOff ? label('localDisabled') : needsReselect ? [capture.message,label('reselect')].filter(Boolean).join(' ') :
      app && !app.sameOutput ? label('route',{app:app.name,output:app.outputName}) :
      capture.busy || !app ? capture.message || (!apps.length ? label('empty') : '') : '';
  };
  const load = async () => {
    const current = ++revision;
    apps = [];
    showOptions();
    render();
    if (section.hidden || select.disabled) return;
    try {
      const listed = await capture.list();
      if (current !== revision) return;
      apps = Array.isArray(listed) ? listed : [];
      showOptions();
    } catch (error) { console.warn('App Audio list:',error); }
    render();
  };
  select.addEventListener('change',() => { needsReselect = false; render(); });
  input.addEventListener('change',load);
  output.addEventListener('change',render);
  refresh.addEventListener('click',load);
  stop.addEventListener('click',() => {
    select.value = '';
    needsReselect = false;
    void capture.stop();
  });
  const onState = () => {
    if (selected()) render();
    else void load();
  };
  capture.addEventListener('change',onState);
  void load();
  return {selected, load, render, reselect() { needsReselect = true; return load(); },
    close() { ++revision; capture.removeEventListener('change',onState); }};
}
