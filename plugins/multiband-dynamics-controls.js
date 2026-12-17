// Shared by the five-band compressor and expander.
class MultibandDynamicsControls {
  static updateCrossovers(plugin, params) {
    if (params.f1 === undefined && params.f2 === undefined &&
        params.f3 === undefined && params.f4 === undefined) return false;

    // A change to an earlier split can also raise every later split.
    let previous = 0;
    for (const [key, minimum, maximum] of [
      ['f1', 20, 500], ['f2', 100, 2000], ['f3', 500, 8000], ['f4', 1000, 20000]
    ]) {
      const value = params[key] === undefined ? plugin[key]
        : plugin.parseFiniteNumber(params[key], minimum, maximum, plugin[key]);
      const lower = previous > minimum ? previous : minimum;
      previous = value < lower ? lower : (value > maximum ? maximum : value);
      plugin[key] = previous;
      if (typeof document === 'undefined') continue;
      const id = `${plugin.id}-${plugin.name}-freq${key[1]}`;
      const slider = document.getElementById(id + '-slider');
      const number = document.getElementById(id + '-number');
      if (slider) {
        slider.value = previous;
        window.uiManager?.refreshRangeFillStyling?.(slider);
      }
      if (number) number.value = previous;
    }
    return true;
  }

  // Element ids of one band control row. Shared by createUI() and
  // syncBandControls(plugin) so the two can never drift apart.
  static bandControlIds(plugin, bandIndex, label) {
    const paramName = label.toLowerCase().replace(/[^a-z0-9]/g, '');
    return {
      slider: `${plugin.id}-${plugin.name}-band${bandIndex+1}-${paramName}-slider`,
      number: `${plugin.id}-${plugin.name}-band${bandIndex+1}-${paramName}-number`
    };
  }

  // The per-band rows are hand-built and their values live in plugin.bands[i],
  // which the modelKey sync of PluginBase cannot address, so they are pushed
  // back into the DOM here.
  static syncBandControls(plugin) {
    if (typeof document === 'undefined') return;
    const controls = [
      ['Threshold (dB):', 't'],
      ['Ratio:', 'r'],
      ['Attack (ms):', 'a'],
      ['Release (ms):', 'rl'],
      ['Knee (dB):', 'k'],
      ['Gain (dB):', 'g']
    ];
    // Tested per element, so one control being held still lets every other band track.
    const heldByUser = el => plugin.isHeldByUser(el);
    for (let i = 0; i < plugin.bands.length; i++) {
      const band = plugin.bands[i];
      if (!band) continue;
      for (const [label, key] of controls) {
        const ids = this.bandControlIds(plugin, i, label);
        const slider = document.getElementById(ids.slider);
        const number = document.getElementById(ids.number);
        if (slider && !heldByUser(slider)) {
          const min = Number(slider.dataset.rangeFineMin);
          const max = Number(slider.dataset.rangeFineMax);
          slider.value = min > 0
            ? 100 * Math.log(band[key] / min) / Math.log(max / min)
            : band[key];
          window.uiManager?.refreshRangeFillStyling?.(slider);
        }
        if (number && !heldByUser(number)) number.value = band[key];
      }
    }
  }
}
