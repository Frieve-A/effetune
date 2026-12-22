from __future__ import annotations

import unittest
import importlib.metadata
import json
from pathlib import Path

import numpy as np

import effetune
from effetune._generated_effects import EFFECT_CLASSES, EFFECT_METADATA
from effetune.chain import _canonicalize_processing_parameters
from effetune.validation import pack_parameter_bytes, pack_parameters


class ValidationAndEffectsTests(unittest.TestCase):
    def test_sixteen_channel_single_and_pair_selections(self) -> None:
        selections = [(str(index + 1), index, 1) for index in range(8, 16)]
        selections += [("910", 8, 2), ("1112", 10, 2), ("1314", 12, 2), ("1516", 14, 2)]
        for channel, start, count in selections:
            with self.subTest(channel=channel):
                output = effetune.Volume(volume=-6, channel=channel).process(
                    np.ones((16, 8), dtype=np.float32), sample_rate=48000,
                )
                expected = np.ones((16, 8), dtype=np.float32)
                expected[start:start + count] = 10 ** (-6 / 20)
                np.testing.assert_allclose(output, expected, atol=1e-6, rtol=0)

    def test_runtime_version_matches_wheel_and_package_manifests(self) -> None:
        repository_root = Path(__file__).resolve().parents[4]
        npm_data = json.loads(
            (repository_root / "dsp" / "bindings" / "js" / "package.json").read_text(
                encoding="utf-8"
            )
        )
        self.assertEqual(effetune.__version__, importlib.metadata.version("effetune"))
        self.assertEqual(effetune.__version__, npm_data["version"])

    def test_unknown_generated_factory_type_uses_public_effect_error(self) -> None:
        with self.assertRaises(effetune.EffectError):
            effetune._generated_effects.create_effect("NotAnEffect")

    def test_swing_sample_rates_and_delay(self) -> None:
        chain = effetune.Chain([effetune.Swing(quarter_note=7, eighth_note=4, sixteenth_note=2)])
        for rate in (44_100, 48_000, 88_200, 96_000, 176_400, 192_000):
            with self.subTest(rate=rate), chain.stream(rate, channels=2) as stream:
                self.assertEqual(stream.latency_samples, rate * 280 // 1000)
        with self.assertRaises(effetune.ValidationError):
            chain.stream(32_000, channels=2)

    def test_just_intonation_round_trip_and_pair_processing(self) -> None:
        effect = effetune.JustIntonation(key="F#", mode="Minor", channel="34")
        document = effetune.Chain([effect]).to_dict()
        chain = effetune.Chain.from_preset(json.dumps(document))
        self.assertEqual(chain.to_dict(), document)
        self.assertEqual(chain.effects[0].parameters, {"key": "F#", "mode": "Minor"})
        with self.assertRaises(effetune.ValidationError):
            effetune.JustIntonation(key="Db")
        with self.assertRaises(effetune.ValidationError):
            chain.stream(44_100, channels=4)
        with self.assertRaises(effetune.ValidationError):
            effetune.Chain([effetune.JustIntonation(channel="left")]).stream(
                48_000, channels=2
            )

        with chain.stream(96_000, channels=4) as stream:
            latency = stream.latency_samples
            self.assertEqual(latency, 11956)
            source = np.zeros((4, latency + 64), dtype=np.float32)
            source[:, 0] = [0.25, -0.25, 0.125, -0.125]
            output = stream.process(source)
        np.testing.assert_array_equal(np.argmax(np.abs(output), axis=1), [latency] * 4)
        np.testing.assert_allclose(output[:, latency], source[:, 0], atol=1e-6, rtol=0)

    def test_mode_swap_pair_and_legacy_import(self) -> None:
        defaults = {"conversion": "Swap", "fromScale": 0, "toScale": 14}
        for channel, expected, enabled in (
            (None, "stereo", True), ("34", "34", True),
            ("A", "all", False), ("L", "left", False),
        ):
            with self.subTest(channel=channel):
                document, _ = effetune.import_legacy_preset({
                    "pipeline": [{
                        "name": "Mode Swap", "channel": channel,
                        "parameters": {"im": "Minor", "ky": "F#"},
                    }],
                })
                entry = document["chain"][0]
                self.assertEqual(entry["channel"], expected)
                self.assertEqual(entry["enabled"], enabled)
                self.assertEqual(entry["parameters"], {
                    "inputMode": "Minor", "key": "F#", "minorScale": "Natural", **defaults,
                })

        updated, _ = effetune.import_legacy_preset({
            "plugins": [{"nm": "Mode Swap", "im": "Major", "ky": "F#", "ms": "Melodic", "ch": "34"}],
        })
        self.assertEqual(updated["chain"][0]["parameters"], {
            "inputMode": "Major", "key": "F#", "minorScale": "Melodic", **defaults,
        })
        chain = effetune.Chain([
            effetune.ModeSwap(input_mode="Major", key="F#", minor_scale="Melodic", channel="34"),
        ])
        self.assertEqual(chain.to_dict(), updated)
        self.assertEqual(effetune.Chain.from_preset(json.dumps(updated)).to_dict(), updated)
        with self.assertRaises(effetune.ValidationError):
            chain.stream(50_000, channels=4)
        with self.assertRaises(effetune.ValidationError):
            effetune.Chain([effetune.ModeSwap(channel="left")]).stream(48_000, channels=2)
        for sample_rate, latency in (
            (44_100, 11264), (48_000, 11264), (88_200, 22654), (96_000, 22654),
            (176_400, 45434), (192_000, 45434), (352_800, 90994), (384_000, 90994),
        ):
            with self.subTest(sample_rate=sample_rate), chain.stream(sample_rate, channels=4) as stream:
                self.assertEqual(stream.latency_samples, latency)

    def test_mode_swap_scales_chain_events_and_graph_reconstruction(self) -> None:
        preset, _ = effetune.import_legacy_preset({
            "pipeline": [{"id": "mode", "name": "Mode Swap", "parameters": {"cv": "Scales", "fs": 10, "ts": 6}}],
        })
        effect = effetune.ModeSwap(id="mode", conversion="Scales", from_scale=10, to_scale=6, channel="stereo")
        self.assertEqual(preset, effetune.Chain([effect]).to_dict())
        restored = effetune.Chain.from_preset(json.dumps(preset))
        graph = effetune.Graph.from_chain(restored)
        self.assertEqual(graph.to_chain().to_dict(), preset)
        with self.assertRaises(effetune.ValidationError):
            effetune.ModeSwap(to_scale=48)

        entry = preset["chain"][0]
        tone = (0.25 * np.sin(2 * np.pi * 440 * np.arange(24000) / 48000)).astype(np.float32)
        source = np.stack([tone, tone])
        with effetune.Chain([effetune.ModeSwap(id="mode", channel="stereo")]).stream(48000, channels=2) as stream:
            actual = stream.process(source, events=[{
                "frame": 0, "effectId": entry["id"], "parameters": entry["parameters"],
            }])
        with graph.stream(48000, channels=2) as stream:
            with self.assertRaises(effetune.ValidationError) as raised:
                stream.set_param(entry["id"], "toScale", 47)
            self.assertEqual(raised.exception.code, "GRAPH_RECONFIGURATION_REQUIRED")
            np.testing.assert_allclose(actual, stream.process(source), rtol=0, atol=1e-6)

    def test_harmonic_eq_pair_and_legacy_import(self) -> None:
        previous_gains = [-6, -3.5, -3, -2.5, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 2.5, 3, 6]
        limits = [-18 if order % 2 == 0 else 18 for order in range(16)]
        for gains in (previous_gains, limits, [-gain for gain in limits]):
            parameters = {f"g{index}": gain for index, gain in enumerate(gains)}
            self.assertEqual(effetune.HarmonicEQ(harmonic_gain=gains).parameters, {"harmonicGain": tuple(gains)})
            for channel, expected, enabled in (
                (None, "stereo", True), ("34", "34", True),
                ("A", "all", False), ("L", "left", False),
            ):
                with self.subTest(channel=channel, gains=gains):
                    document, _ = effetune.import_legacy_preset({
                        "pipeline": [{
                            "name": "Harmonic EQ", "channel": channel,
                            "parameters": parameters,
                        }],
                    })
                    entry = document["chain"][0]
                    self.assertEqual(entry["channel"], expected)
                    self.assertEqual(entry["enabled"], enabled)
                    self.assertEqual(entry["parameters"], {"harmonicGain": gains})
                    self.assertEqual(effetune.Chain.from_preset(json.dumps(document)).to_dict(), document)

        with self.assertRaises(effetune.ValidationError):
            effetune.HarmonicEQ(harmonic_gain=[0])
        for gain in (-18.1, 18.1):
            with self.assertRaises(effetune.ValidationError):
                effetune.HarmonicEQ(harmonic_gain=[0] * 15 + [gain])
        chain = effetune.Chain([effetune.HarmonicEQ(channel="34")])
        with self.assertRaises(effetune.ValidationError):
            chain.stream(50_000, channels=4)
        with self.assertRaises(effetune.ValidationError):
            effetune.Chain([effetune.HarmonicEQ()]).stream(48_000, channels=4)
        with self.assertRaises(effetune.ValidationError):
            effetune.Chain([effetune.HarmonicEQ(channel="left")]).stream(48_000, channels=2)
        for sample_rate, latency in (
            (44_100, 4800), (48_000, 4800), (88_200, 9726), (96_000, 9726),
            (176_400, 19578), (192_000, 19578), (352_800, 39282), (384_000, 39282),
        ):
            with self.subTest(sample_rate=sample_rate), chain.stream(sample_rate, channels=4) as stream:
                self.assertEqual(stream.latency_samples, latency)
                if sample_rate == 96_000:
                    source = np.zeros((4, latency + 64), dtype=np.float32)
                    source[:, 0] = [0.25, -0.25, 0.125, -0.125]
                    output = stream.process(source)
                    np.testing.assert_array_equal(np.argmax(np.abs(output), axis=1), [latency] * 4)
                    np.testing.assert_allclose(output[:, latency], source[:, 0], atol=1e-6, rtol=0)
        for channels in (1, 2):
            with effetune.Chain([effetune.HarmonicEQ()]).stream(48_000, channels=channels) as stream:
                self.assertEqual(stream.latency_samples, 4800)

    def test_f0_saturation_pair_and_legacy_import(self) -> None:
        for channel, expected, enabled in (
            (None, "stereo", True), ("34", "34", True),
            ("A", "all", False), ("L", "left", False),
        ):
            with self.subTest(channel=channel):
                document, _ = effetune.import_legacy_preset({
                    "pipeline": [{
                        "name": "F0 Saturation", "channel": channel,
                        "parameters": {"dr": 64, "bs": 0.15, "mx": 75},
                    }],
                })
                entry = document["chain"][0]
                self.assertEqual(entry["channel"], expected)
                self.assertEqual(entry["enabled"], enabled)
                self.assertEqual(entry["parameters"], {"drive": 64, "bias": 0.15, "mix": 75})
                self.assertEqual(effetune.Chain.from_preset(json.dumps(document)).to_dict(), document)

        self.assertEqual(
            effetune.F0Saturation(drive=64, bias=0.15, mix=75).parameters,
            {"drive": 64, "bias": 0.15, "mix": 75},
        )
        with self.assertRaises(effetune.ValidationError):
            effetune.F0Saturation(drive=64.1)
        for bias in (-0.31, 0.31):
            with self.assertRaises(effetune.ValidationError):
                effetune.F0Saturation(bias=bias)
        chain = effetune.Chain([effetune.F0Saturation(channel="34", bias=0.3, mix=0)])
        with self.assertRaises(effetune.ValidationError):
            chain.stream(50_000, channels=4)
        with self.assertRaises(effetune.ValidationError):
            effetune.Chain([effetune.F0Saturation()]).stream(48_000, channels=4)
        with self.assertRaises(effetune.ValidationError):
            effetune.Chain([effetune.F0Saturation(channel="left")]).stream(48_000, channels=2)
        for sample_rate, latency in (
            (44_100, 9925), (48_000, 10526), (88_200, 19976), (96_000, 21178),
            (176_400, 40078), (192_000, 42482), (352_800, 80282), (384_000, 85090),
        ):
            with self.subTest(sample_rate=sample_rate), chain.stream(sample_rate, channels=4) as stream:
                self.assertEqual(stream.latency_samples, latency)
                if sample_rate == 96_000:
                    source = np.zeros((4, latency + 64), dtype=np.float32)
                    source[:, 0] = [0.25, -0.25, 0.125, -0.125]
                    output = stream.process(source)
                    np.testing.assert_array_equal(np.argmax(np.abs(output), axis=1), [latency] * 4)
                    np.testing.assert_allclose(output[:, latency], source[:, 0], atol=1e-6, rtol=0)
        for channels in (1, 2):
            with effetune.Chain([effetune.F0Saturation(mix=0)]).stream(48_000, channels=channels) as stream:
                self.assertEqual(stream.latency_samples, 10526)

    def test_generated_catalog_imports_and_constructs_all_approved_classes(self) -> None:
        self.assertEqual(len(EFFECT_CLASSES), len(EFFECT_METADATA["effects"]))
        self.assertIn("BassExtender", EFFECT_CLASSES)
        asset_effects = {
            "CrosstalkCancellation",
            "FIRCrossover",
            "FiveBandFIRPEQ",
            "GroupDelayEQ",
            "GroupDelayPEQ",
            "HeadphoneEQ",
            "IRReverb",
            "RoomEQ",
        }
        for name, effect_class in EFFECT_CLASSES.items():
            effect = (
                effect_class(assets={"impulseResponse": "room"})
                if name in asset_effects
                else effect_class(assets={"soundFont": "bank"})
                if name == "SoundFontPlayer"
                else effect_class()
            )
            self.assertEqual(effect.type, name)
        bass_extender = effetune.BassExtender(amount=100, output_gain=-6)
        self.assertEqual(
            bass_extender.parameters, {"amount": 100, "outputGain": -6}
        )

    def test_public_catalog_mutation_does_not_change_runtime_metadata(self) -> None:
        self.assertIsNot(effetune.EFFECT_METADATA, EFFECT_METADATA)
        public_volume = next(
            entry
            for entry in effetune.EFFECT_METADATA["effects"]
            if entry["type"] == "Volume"
        )
        internal_volume = next(
            entry for entry in EFFECT_METADATA["effects"] if entry["type"] == "Volume"
        )
        public_maximum = public_volume["parameters"][0]["maximum"]
        try:
            public_volume["parameters"][0]["maximum"] = -100
            self.assertEqual(internal_volume["parameters"][0]["maximum"], 24)
            self.assertEqual(effetune.Volume(volume=0).parameters["volume"], 0)
        finally:
            public_volume["parameters"][0]["maximum"] = public_maximum

    def test_parameter_validation_is_semantic_and_finite(self) -> None:
        with self.assertRaises(effetune.ValidationError):
            effetune.Compressor(ratio=21)
        with self.assertRaises(effetune.ValidationError):
            effetune.Compressor(threshold=float("nan"))
        with self.assertRaises(effetune.ValidationError):
            effetune.FiveBandPEQ(gains=(0, 0))
        with self.assertRaises(effetune.ValidationError):
            effetune.HardClipping(mode="unknown")

    def test_note_spectrogram_keeps_app_display_options_private_and_off(self) -> None:
        effect = effetune.NoteSpectrogram(timbre_enabled=True, chord_key_enabled=True)
        packed, _, _ = pack_parameters(effect)
        np.testing.assert_array_equal(packed, [28, 91, 1, 1, 0, 0])
        for name in ("pitchDisplay", "highPrecision"):
            self.assertNotIn(name, effect.parameters)

    def test_analyzer_midi_ranges_are_canonicalized_for_processing(self) -> None:
        supplied = {"minimumMidi": 91, "maximumMidi": 28}
        canonical = {"minimumMidi": 28, "maximumMidi": 91}
        for effect_type, effect_class in (
            ("NoteSpectrogram", effetune.NoteSpectrogram),
            ("PitchMeter", effetune.PitchMeter),
        ):
            with self.subTest(effect_type=effect_type):
                effect = effect_class(minimum_midi=91, maximum_midi=28)
                self.assertEqual(
                    {name: effect.parameters[name] for name in supplied}, supplied
                )
                self.assertEqual(
                    _canonicalize_processing_parameters(effect_type, effect.parameters),
                    effect.parameters | canonical,
                )
                self.assertEqual(
                    {name: effect.parameters[name] for name in supplied}, supplied
                )

                for names in (
                    ("minimumMidi", "maximumMidi"),
                    ("maximumMidi", "minimumMidi"),
                ):
                    with self.subTest(order=names):
                        pending: dict[str, int] = {}
                        defaults = dict(effect_class().parameters)
                        for name in names:
                            pending[name] = supplied[name]
                            same_frame = _canonicalize_processing_parameters(
                                effect_type, defaults | pending
                            )
                            self.assertLessEqual(
                                same_frame["minimumMidi"], same_frame["maximumMidi"]
                            )
                        self.assertEqual(
                            {name: same_frame[name] for name in canonical}, canonical
                        )

                        processing = effect.parameters | canonical
                        for name in names:
                            processing = _canonicalize_processing_parameters(
                                effect_type, processing | {name: supplied[name]}
                            )
                            self.assertLessEqual(
                                processing["minimumMidi"], processing["maximumMidi"]
                            )
                        self.assertEqual(
                            {name: processing[name] for name in canonical}, canonical
                        )

    def test_phaser_stage_choices_are_preserved_and_odd_values_are_rejected(self) -> None:
        for stages in (2, 4, 6, 8, 10, 12):
            with self.subTest(stages=stages):
                self.assertEqual(
                    effetune.Phaser(stages=stages).parameters["stages"], stages
                )
                chain = effetune.Chain.from_preset(
                    {
                        "version": 1,
                        "chain": [
                            {
                                "type": "Phaser",
                                "parameters": {"stages": stages},
                            }
                        ],
                    }
                )
                self.assertEqual(chain.effects[0].parameters["stages"], stages)

        for stages in (3, 5, 7, 9, 11):
            with self.subTest(stages=stages):
                with self.assertRaises(effetune.ValidationError):
                    effetune.Phaser(stages=stages)
                with self.assertRaises(effetune.ValidationError):
                    effetune.Chain.from_preset(
                        {
                            "version": 1,
                            "chain": [
                                {
                                    "type": "Phaser",
                                    "parameters": {"stages": stages},
                                }
                            ],
                        }
                    )

    def test_chain_version_and_effect_channel_fail_with_validation_errors(self) -> None:
        with self.assertRaises(effetune.ValidationError):
            effetune.Chain.from_preset({"version": True, "chain": []})
        for channel in (None, 1, [], {}):
            with self.subTest(channel=channel), self.assertRaises(effetune.ValidationError):
                effetune.Volume(channel=channel)

    def test_ir_asset_reference_is_required(self) -> None:
        with self.assertRaises(effetune.AssetError):
            effetune.IRReverb()
        with self.assertRaises(effetune.AssetError):
            effetune.IRReverb(
                assets={"impulseResponse": "room", "unknown": "room"}
            )
        with self.assertRaises(effetune.AssetError):
            effetune.Chain.from_preset(
                {
                    "version": 1,
                    "chain": [
                        {
                            "type": "Volume",
                            "parameters": {},
                            "assets": {"impulseResponse": "room"},
                        }
                    ],
                }
            )

    def test_block_size_has_a_dedicated_bounded_contract(self) -> None:
        audio = np.zeros((1, 1), dtype=np.float32)
        chain = effetune.Chain()
        for value in (1, 16_384):
            with self.subTest(valid=value):
                np.testing.assert_array_equal(
                    chain.process(audio, sample_rate=48_000, block_size=value),
                    audio,
                )
                with chain.stream(
                    48_000, channels=1, block_size=value
                ) as stream:
                    np.testing.assert_array_equal(stream.process(audio), audio)
        for value in (True, 0, 16_385, 1.5):
            with self.subTest(invalid=value):
                with self.assertRaises(effetune.ValidationError):
                    chain.process(audio, sample_rate=48_000, block_size=value)
                with self.assertRaises(effetune.ValidationError):
                    chain.stream(48_000, channels=1, block_size=value)

    def test_audio_contract_rejects_dtype_shape_and_nonfinite_values(self) -> None:
        effect = effetune.Volume()
        with self.assertRaises(effetune.ValidationError):
            effect.process(np.zeros((1, 8), dtype=np.float64), sample_rate=48_000)
        with self.assertRaises(effetune.ValidationError):
            effect.process(np.zeros(8, dtype=np.float32), sample_rate=48_000)
        audio = np.zeros((1, 8), dtype=np.float32)
        audio[0, 3] = np.nan
        with self.assertRaises(effetune.ValidationError):
            effect.process(audio, sample_rate=48_000)

    def test_audio_contract_hints_only_for_likely_interleaved_shapes(self) -> None:
        effect = effetune.Volume()
        likely_interleaved = np.zeros((32, 2), dtype=np.float32)
        with self.assertRaisesRegex(
            effetune.ValidationError,
            r"np\.ascontiguousarray\(audio\.T, dtype=np\.float32\)",
        ):
            effect.process(likely_interleaved, sample_rate=48_000)

        true_seventeen_channel = np.zeros((17, 32), dtype=np.float32)
        with self.assertRaises(effetune.ValidationError) as caught:
            effect.process(true_seventeen_channel, sample_rate=48_000)
        self.assertEqual(str(caught.exception), "audio supports at most 16 channels")

        planar = np.zeros((2, 256), dtype=np.float32)
        frame_slice = planar[:, 0:128]
        self.assertFalse(frame_slice.flags.c_contiguous)
        expected = (
            "audio must be C-contiguous planar data; frame-direction slices such as "
            "audio[:, start:stop] are non-contiguous views, so pass "
            "np.ascontiguousarray(block)"
        )
        with self.assertRaises(effetune.ValidationError) as caught:
            effect.process(frame_slice, sample_rate=48_000)
        self.assertEqual(str(caught.exception), expected)
        with effetune.Chain([effetune.Volume()]).stream(
            48_000, channels=2, block_size=128
        ) as stream:
            with self.assertRaises(effetune.ValidationError) as caught:
                stream.process(frame_slice)
            self.assertEqual(str(caught.exception), expected)
            np.testing.assert_array_equal(
                stream.process(np.ascontiguousarray(frame_slice)),
                np.zeros((2, 128), dtype=np.float32),
            )

    def test_seed_is_strict_uint32(self) -> None:
        audio = np.zeros((1, 8), dtype=np.float32)
        chain = effetune.Chain()
        for value in (True, -1, 2**32, 1.5):
            with self.subTest(value=value), self.assertRaises(effetune.ValidationError):
                chain.process(audio, sample_rate=48_000, seed=value)

    def test_duplicate_explicit_ids_are_rejected(self) -> None:
        with self.assertRaises(effetune.ValidationError):
            effetune.Chain(
                [effetune.Volume(id="same"), effetune.Compressor(id="same")]
            )

    @staticmethod
    def _parameter_index(effect_type: str, parameter: str) -> int:
        """Locate a parameter in the packed layout by name.

        The packed order follows the catalog, so a parameter added ahead of an
        existing one shifts every index behind it. Resolving the position here
        keeps these assertions about the encoding rather than about the layout.
        """
        effect = next(
            entry
            for entry in EFFECT_METADATA["effects"]
            if entry["type"] == effect_type
        )
        return next(
            index
            for index, item in enumerate(effect["parameters"])
            if item["name"] == parameter
        )

    def test_string_encoded_map_values_pack_as_enum_indexes(self) -> None:
        fm_50, _, _ = pack_parameters(
            effetune.FMRadioSimulator(emphasis="50us")
        )
        fm_75, _, _ = pack_parameters(
            effetune.FMRadioSimulator(emphasis="75us")
        )
        ir, _, _ = pack_parameters(
            effetune.IRReverb(
                assets={"impulseResponse": "room"},
                channel_mode="mono",
                latency=128,
            )
        )
        emphasis = self._parameter_index("FMRadioSimulator", "emphasis")
        channel_mode = self._parameter_index("IRReverb", "channelMode")
        latency = self._parameter_index("IRReverb", "latency")
        self.assertEqual(float(fm_50[emphasis]), 0.0)
        self.assertEqual(float(fm_75[emphasis]), 1.0)
        self.assertEqual(float(ir[channel_mode]), 1.0)
        self.assertEqual(float(ir[latency]), 1.0)

    def test_matrix_routes_pack_into_the_structured_parameter_contract(self) -> None:
        packed = pack_parameter_bytes(effetune.Matrix(matrix_routes="00p1223"))
        np.testing.assert_array_equal(
            packed,
            np.array([1, 0, 3, 0, 0, 0, 0, 1, 2, 1, 2, 3, 0], dtype=np.uint8),
        )
        fixture = json.loads(
            (
                Path(__file__).resolve().parents[2]
                / "common"
                / "matrix-routes-v1.fixture.json"
            ).read_text(encoding="utf-8")
        )["routeStrings"]
        definition = next(
            entry
            for entry in EFFECT_METADATA["effects"]
            if entry["type"] == "Matrix"
        )["parameters"][0]
        self.assertEqual(definition["name"], "matrixRoutes")
        self.assertEqual(definition["pattern"], fixture["pattern"])
        for routes in fixture["valid"]:
            with self.subTest(valid=routes):
                self.assertEqual(
                    effetune.Matrix(matrix_routes=routes).parameters["matrixRoutes"],
                    routes,
                )
        for routes in fixture["invalid"]:
            with self.subTest(invalid=routes):
                with self.assertRaises(effetune.ValidationError) as rejected:
                    effetune.Matrix(matrix_routes=routes)
                self.assertEqual(
                    str(rejected.exception),
                    "Matrix.matrixRoutes has an invalid format; expected a string "
                    "matching ^(?:p?[0-9a-f][0-9a-f])*$ (for example '0011')",
                )
        np.testing.assert_array_equal(
            pack_parameter_bytes(effetune.Matrix(matrix_routes="abpff")),
            np.array([1, 0, 2, 0, 10, 11, 0, 15, 15, 1], dtype=np.uint8),
        )
        dense_routes = "".join(f"{source:x}{destination:x}" for source in range(16) for destination in range(16))
        dense_packed = pack_parameter_bytes(effetune.Matrix(matrix_routes=dense_routes))
        np.testing.assert_array_equal(dense_packed[:4], np.array([1, 0, 0, 1], dtype=np.uint8))
        self.assertEqual(len(dense_packed), 4 + 256 * 3)
        out_of_range = pack_parameter_bytes(effetune.Matrix(matrix_routes="88"))
        np.testing.assert_array_equal(
            out_of_range,
            np.array([1, 0, 1, 0, 8, 8, 0], dtype=np.uint8),
        )
        source = np.ones((2, 8), dtype=np.float32)
        output = effetune.Matrix(matrix_routes="88").process(
            source, sample_rate=48_000
        )
        np.testing.assert_array_equal(output, np.zeros_like(source))
        chain = effetune.Chain(
            [effetune.Matrix(id="matrix", matrix_routes="88")]
        )
        with chain.stream(48_000, channels=2, block_size=8) as stream:
            with self.assertRaises(effetune.ValidationError):
                stream.process(
                    source,
                    events=[
                        {
                            "frame": 0,
                            "effectId": "matrix",
                            "parameters": {"matrixRoutes": "0011p"},
                        }
                    ],
                )
            np.testing.assert_array_equal(
                stream.process(source), np.zeros_like(source)
            )
        self.assertIsNone(pack_parameter_bytes(effetune.Volume()))
        with self.assertRaises(effetune.ValidationError):
            pack_parameter_bytes(effetune.Matrix(matrix_routes="00" * 1025))

    def test_static_link_dependency_licenses_are_packaged(self) -> None:
        package = Path(effetune.__file__).resolve().parent
        for filename, attribution in [
            ("PFFFT-LICENSE.txt", "University Corporation for Atmospheric"),
            ("NANOBIND-LICENSE.txt", "Wenzel Jakob"),
            ("ROBIN-MAP-LICENSE.txt", "Thibaut Goetghebuer-Planchon"),
        ]:
            self.assertIn(
                attribution, (package / "licenses" / filename).read_text("utf-8")
            )
        dsp_notice = package / "licenses" / "DSP-NOTICE.txt"
        repository_root = Path(__file__).resolve().parents[4]
        self.assertEqual(
            dsp_notice.read_text("utf-8"),
            (repository_root / "plugins" / "dsp" / "NOTICE.txt").read_text("utf-8"),
        )


if __name__ == "__main__":
    unittest.main()
