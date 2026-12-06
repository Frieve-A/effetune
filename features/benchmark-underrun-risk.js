// Each trial starts at the same DSP phase and records one load percentage per block.
export function calculateUnderrunRisk(profiles) {
    const blocks = profiles[0]?.length;
    if (profiles.length < 3 || !blocks || profiles.some(profile => profile.length !== blocks)) {
        throw new RangeError('Underrun risk requires at least three aligned timing profiles');
    }
    const phase = new Float64Array(profiles.length);
    let total = 0;
    let peakPercent = 0;
    const middle = Math.floor(phase.length / 2);
    for (let block = 0; block < blocks; block++) {
        for (let trial = 0; trial < profiles.length; trial++) {
            phase[trial] = profiles[trial][block];
        }
        phase.sort();
        const median = phase.length % 2 ? phase[middle] : (phase[middle - 1] + phase[middle]) / 2;
        total += median;
        if (median > peakPercent) peakPercent = median;
    }
    const meanPercent = total / blocks;
    const deltaPercent = Math.max(0, peakPercent - meanPercent);
    const riskPercent = meanPercent >= 100 ? null : Math.min(100, 100 * deltaPercent / (100 - meanPercent));
    return { meanPercent, peakPercent, deltaPercent, riskPercent };
}
