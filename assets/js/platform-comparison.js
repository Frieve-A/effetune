(() => {
  const comparison = document.querySelector('.platform-comparison');
  if (!comparison) return;

  const controls = comparison.querySelector('.comparison-controls');
  const all = controls.querySelector('[data-select-all]');
  const configurations = [...controls.querySelectorAll('[data-configuration]')];
  const rows = comparison.querySelectorAll('tr');
  const results = comparison.querySelector('[data-comparison-results]');
  const empty = comparison.querySelector('[data-empty-selection]');

  function updateColumns() {
    const visible = configurations.map(option => option.checked);
    const count = visible.filter(Boolean).length;
    all.checked = count === visible.length;
    all.indeterminate = count > 0 && !all.checked;
    results.hidden = count === 0;
    empty.hidden = count > 0;
    for (const row of rows) {
      visible.forEach((show, index) => { row.cells[index + 1].hidden = !show; });
    }
  }

  controls.addEventListener('change', event => {
    if (event.target === all) {
      for (const option of configurations) option.checked = all.checked;
    }
    updateColumns();
  });

  updateColumns();
  controls.hidden = false;
})();
