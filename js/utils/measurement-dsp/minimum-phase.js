// The causal part of the real cepstrum gives the minimum-phase response for
// the supplied one-sided magnitude. Its real log-spectrum is left unchanged.
export function minimumPhaseForMagnitude(magnitudes, fft) {
    const logMagnitude = Float64Array.from(magnitudes, magnitude => Math.log(Math.max(1e-10, magnitude)));
    const cepstrum = fft.inverseRealTransform(logMagnitude);
    for (let index = 1; index < fft.size / 2; index += 1) cepstrum[index] *= 2;
    cepstrum.fill(0, fft.size / 2 + 1);
    return fft.realTransform(cepstrum).imag;
}
