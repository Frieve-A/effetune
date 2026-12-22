# Mode Swap models

The MIT-licensed models use only original synthetic training material.
The mask estimates the fraction of a stereo peak belonging to notes to
shift by a semitone. The direction model helps decide which notes to shift
in Melodic mode. The key estimator is separate.

## Inference

For a peak at interpolated bin x, each input row describes a possible
fundamental x/k, in order k = 1 through 10. The 62 columns in `mask.h` are
ordered as follows.

1. Rounded MIDI note centered on 56 and divided by 30, reciprocal harmonic
   number, twice the absolute semitone detuning, moved-degree indicator,
   shared-degree indicator and moved-degree indicator for the adjacent note
   in the direction of detuning.
2. Peak prominence, log-magnitude curvature, absolute deviation of right
   power fraction from 0.5, persistence two hops earlier and later, normalized
   stereo cross-power, log magnitude relative to the frame maximum divided by
   five, and window size divided by 6144 minus one.
3. For harmonics 1 through 8 of the candidate, six values each. The first
   is Gaussian frequency support. The other five are multiplied by that
   support and encode relative log level, pan distance, prominence, stereo
   cross-power distance and difference in persistence change. Absent peaks
   contribute zeros.

Each weight matrix is stored row-major with inputs indexing rows and outputs
indexing columns. The corresponding bias follows each matrix. Apply the shared
62 × 40 and 40 × 12 layers to each row and concatenate the ten outputs
in candidate order. Apply 120 × 36 then 36 × 1. Use ReLU after the first
three layers. Major to natural minor and all minor to major conversions
use `weights.h` and the sigmoid of 1.25 times the final logit. Major to
harmonic or melodic minor uses `tuned_weights.h` and the unscaled sigmoid.
For each fundamental and adjacent pitch, evaluate the move rule at that
pitch. A retained sixth or seventh counts as shared.

For a numerical check, fill the ten rows in order with `(i % 13) / 16.0`
for zero-based flat indices i = 0 through 619. The first embedding starts
with 0.526298, 0.572138, 0.135453. The final logit is about −0.365933
and the returned fraction is about 0.387599.

The SHA-256 of all 7,405 IEEE 754 binary32 values in declaration order,
little-endian without padding, is
`03dc3162212cf8e152c0b7c9f8416285882ea0a522bd3d7e04bb4a3be855fc74`.

With the tuned weights and the same input, the first embedding starts with
0.332013, 0.327483, 0. The logit is about −2.104613 and the returned
fraction is about 0.108649. The SHA-256 in the same format is
`114293981026a42f9f992dbe975a688a5fa0fd9d897ed42cb7baf3d75a00a683`.

## Training and selection

The generator rendered separate moving and stationary stems for 720
performances. Each supplied 1,960 sampled peaks. The target was moving
power divided by the sum of both powers at the mixture peak. Sampling
probability was proportional to total power raised to 0.54 × 0.68.
Loss weights corrected that sampling to a power exponent of 0.54.

Training used seed 1337, 672 performances, weighted binary cross entropy
on logits, AdamW, batches of 2,048 and 22 epochs. The initial learning rate
of 0.0035 was multiplied by 0.3 after epochs 13 and 19. The stored parameters
minimized weighted squared error on the 48 held-out performances using the
unscaled sigmoid. Inference requires no training software or recordings.

Fine-tuning used all layers, seed 226, 768 additional performances with
1,280 peaks each, the same loss and batch size, and 21 epochs of AdamW.
The learning rate started at 0.00074 and dropped by a factor of 0.3 after
epochs 12 and 18. Selection minimized weighted squared error on 64 held-out
performances. This improved separation on synthetic harmonic and melodic
minor examples but degraded natural minor, which retains the original mask.

## Fixed scales

`scale_weights.h` estimates which fundamental produced a peak, independently
of the destination scale. For each candidate, replace columns 3–5 (zero-based)
with membership of the nearest note in the source scale, membership of its
neighbor in the direction of detuning, and zero. The shared layers have
dimensions 62 × 24 and 24 × 8. Concatenate ten embeddings, then apply
80 × 24 and 24 × 21. Use ReLU after the first three layers. The final
matrix and bias have three extra zero columns for SIMD alignment.

Apply softmax over the 21 real logits. The first ten correspond to the
nearest notes, the next ten to their neighbors, and the last to an unknown
source. Halve the unknown probability and renormalize. Group candidates by
pitch class and sum the probabilities for each direction of travel. Pair
the seven notes in degree order, including when a raised fourth and lowered
fifth share the same pitch class across scales. Leave out-of-scale notes,
unchanged degrees and the unknown share at the original frequency.

With the numerical input above, the first embedding starts with 1.680762,
0.752806, 0. The first two logits are 0.747041 and 1.237092. As a routing
check, send even indices among the first ten down and odd indices up, with
all neighbors held. The gains are 0.157291 down and 0.463849 up. The
SHA-256 in the format above for 4,181 coefficients without padding is
`13cef519f7e8b768e3f50be03bd1ad4e08f2475eb8c3055999d6b2d158dcc214`.
Including the 75 padding values it is
`1b535ea53be2b83882974a55a1f30ccf1f40bd8fabb5c5e998041fcc529db1f8`.

Training used 1,616 synthetic scenes and 48 held-out scenes, each with
1,024 sampled peaks. The targets were normalized stem powers for twelve
pitch classes and an unknown class. Sampling used power to the exponent
0.71 with inverse-probability correction. AdamW training used seed 9917,
batches of 2,048, weight decay 0.01 and 22 epochs. The learning rate of
0.003 was multiplied by 0.35 after epochs 12 and 18. The weighted loss
combined squared error and 0.45 times cross entropy. Selection minimized
held-out weighted squared error before the unknown probability adjustment.

## Direction for melodic minor

For MIDI notes 24 through 107, `direction.h` measures the fundamental and
four overtones below 6 kHz in the same 6,144-sample transform as the mask.
Each pitch supplies the log1p of three normalized amplitudes (fundamental,
second harmonic, sum of harmonics 3–5) and a weighted right power fraction
relative to 0.5. The 19 pitches centered on a candidate are concatenated
in ascending order with zeros beyond the analyzed range.

`direction_weights.h` contains a 76 × 16 encoder and bias, followed by
the input and recurrent 16 × 48 matrices of a GRU, their two biases in
that order, and a 16 × 1 output layer and bias. All matrices use input
rows. The encoder uses ReLU. Gate order is reset, update, candidate.
The reset gate multiplies the recurrent candidate term including its bias.
The SHA-256 of the 2,881 values in the same format as the masks is
`61a6ff060b45773d5bf6b42392a54df6b0443a95ed4420a1a10e0804d667355e`.

Start with zero state and feed three consecutive vectors using
`(i % 13) / 16.0` for flat indices 0 through 227. The first encoded
vector starts with 0, 0, 2.322353. The final state starts with −0.509557,
−0.049832, 0.341219. The logits are about −1.032228, −1.460066 and
−1.913808. A positive logit keeps the pitch two hops earlier. Each major
sixth and seventh has independent state. Outside the analyzed range the
descending rule applies. Estimates outside the training range of MIDI
36 through 95 are extrapolations.

Training used all scale degrees in 1,200 synthetic scenes, seed 5702,
energy-weighted binary cross entropy, AdamW, batches of 96 and 16 epochs.
Selection maximized energy-weighted accuracy on 240 development scenes.
Training on all degrees improved semitone arrivals in controlled tests.
Repeats and descending lines can still be misclassified.
