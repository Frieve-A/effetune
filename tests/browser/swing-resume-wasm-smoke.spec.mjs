import assert from 'node:assert/strict';

export async function runSwingResumeWasmBrowserSmoke({ browser, baseURL }) {
  const page = await browser.newPage();
  try {
    await page.route('**/swing-resume.html', route =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Swing</title>' }));
    await page.goto(baseURL + '/swing-resume.html');
    const result = await page.evaluate(async () => {
      const { runCodecResumeWasmSmoke } =
        await import('/tests/browser/codec-resume-wasm-smoke.harness.mjs');
      const { generateStimulus } = await import('/tools/dsp-parity/stimuli.mjs');
      const { packSwingPluginParams, SwingPlugin_PARAMS_HASH } =
        await import('/js/audio/dsp-params.generated.js');
      const { resumedSamples, ...report } = await runCodecResumeWasmSmoke({
        pluginType: 'SwingPlugin', label: 'Swing', parameters: { am4: 10, am8: 0, am16: 0 },
        pack: packSwingPluginParams, paramsHash: SwingPlugin_PARAMS_HASH, floatCount: 4,
        rhythm: generateStimulus({ id: 'swingBeat', frames: 144000, channels: 1 })
      });
      // Relative timing cancels both the fixed delay and the capture start offset.
      const first = resumedSamples.findIndex(value => Math.abs(value) > 0.05);
      const last = first + 132000;
      // The bass drum can still be audible here. Look for the sharp hi-hat attack.
      const shift = resumedSamples.slice(last, last + 4800)
        .findIndex((value, i, samples) => i > 0 && Math.abs(value - samples[i - 1]) > 0.05);
      return { ...report, first, shift };
    });
    assert.equal(result.suspendedState, 'suspended');
    assert.equal(result.resumedState, 'running');
    assert.equal(result.resetAckState, 'acknowledged');
    assert.equal(result.resetPolicyCount, 1);
    assert.equal(result.paramHashMatchesArtifact, true);
    assert.equal(result.exactResetMatches, result.sampleCount);
    assert.equal(result.finiteSamples, result.sampleCount);
    assert.ok(result.continuedDifferences > 0);
    assert.ok(result.first >= 0);
    // At 120 BPM, +10% moves the last offbeat by 50 ms (2,400 samples).
    assert.ok(Math.abs(result.shift - 2400) <= 960, `Offbeat shift: ${result.shift} samples`);
  } finally {
    await page.close();
  }
}
