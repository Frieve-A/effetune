"""Integrity checks for the build-time model reader."""

import hashlib
import json
from pathlib import Path
import struct
import tempfile
import unittest

from compact_model import compact_model
from embed_models import DENSE_ALIGNMENT, embed_model, read_model, symbol, unpack_array


class ModelEmbeddingTest(unittest.TestCase):
    def test_production_models(self):
        for folder, names in (
                ("rhythm_analyzer", ("rhythm_d_low", "rhythm_d_mid",
                                     "rhythm_d_high", "tc_tcn_weights", "beat_calibration",
                                     "drum_weights")),
                ("note_spectrogram", ("harmnet_weights", "timbre_weights", "chord_key_weights",
                                      "pedal_trajectory_weights", "pitch_display_weights"))):
            for name in names:
                with self.subTest(model=name):
                    path = Path(__file__).parent.parent / folder / (name + ".json")
                    _, manifest, arrays, data = read_model(path)
                    if manifest.get("layout") == "dense":
                        self.assert_dense_embedding(path, arrays, data)

    def assert_dense_embedding(self, path, arrays, data):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            name = path.stem
            for target in ("coff-x64", "coff-arm64", "elf", "macho", "wasm"):
                out = root / target
                embed_model(path, out, target)
                header = (out / f"{name}.generated.h").read_text()
                self.assertEqual(header.count(f"alignas({DENSE_ALIGNMENT})"), len(arrays))
                if target.startswith("coff"):
                    obj = (out / f"{name}.obj").read_bytes()
                    _, section_count, _, symbols, count, _, _ = struct.unpack_from("<HHIIIHH", obj)
                    self.assertEqual(section_count, 1)
                    self.assertEqual(count, len(arrays))
                    _, _, _, section_size, raw_data, _, _, _, _, flags = struct.unpack_from("<8sIIIIIIHHI", obj, 20)
                    self.assertEqual(flags & 0x00f00000, DENSE_ALIGNMENT.bit_length() << 20)
                    previous_end = 0
                    strings = symbols + count * 18
                    for i, (suffix, _, _, offset, size) in enumerate(arrays):
                        _, name_offset, position, section, _, _, _ = struct.unpack_from("<IIIhHBB", obj, symbols + 18 * i)
                        label = obj[strings + name_offset:].split(b"\0", 1)[0].decode("ascii")
                        self.assertEqual(label, symbol(name, suffix))
                        self.assertEqual(section, 1)
                        self.assertEqual(position % DENSE_ALIGNMENT, 0)
                        self.assertLessEqual(position + size, section_size)
                        self.assertEqual(obj[raw_data + previous_end:raw_data + position], b"\0" * (position - previous_end))
                        self.assertEqual(obj[raw_data + position:raw_data + position + size], data[offset:offset + size])
                        previous_end = position + size
                else:
                    assembly = (out / f"{name}.S").read_text()
                    self.assertEqual(assembly.count(f".p2align {DENSE_ALIGNMENT.bit_length()-1}\n"), len(arrays))
                    for suffix, _, _, offset, size in arrays:
                        label = ("_" if target == "macho" else "") + symbol(name, suffix)
                        self.assertIn(f".globl {label}\n.p2align {DENSE_ALIGNMENT.bit_length()-1}\n{label}:\n", assembly)
                        self.assertIn(f', {offset}, {size}\n', assembly)

    def test_dense_mixed_precision_preserves_binary_and_alignment(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            path = root / "test_dense.json"
            data = struct.pack("<f4x4d", -0.0, 0.25, -1.0, 0.5, 1.0)
            manifest = {"formatVersion": 1, "layout": "dense", "sha256": hashlib.sha256(data).hexdigest(),
                        "arrays": [{"name": "projection", "type": "float", "shape": [1], "container": "stdArray"},
                                   {"name": "local_key::profile", "type": "double", "shape": [2, 2], "container": "array"}]}
            path.write_text(json.dumps(manifest), encoding="utf-8")
            path.with_suffix(".bin").write_bytes(data)
            _, _, arrays, checked = read_model(path)
            self.assertEqual([array[3:] for array in arrays], [(0, 4), (8, 32)])
            self.assertEqual(checked, data)
            self.assert_dense_embedding(path, arrays, data)

    def test_invalid_dense_data_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary).resolve() / "test_dense.json"
            data = struct.pack("<f", 0.5)
            manifest = {"formatVersion": 1, "layout": "dense",
                        "arrays": [{"name": "weights", "type": "float", "shape": [1], "container": "array"}]}
            for value, hash_data, message in ((data[:-1], data, "byte count"),
                                              (data, data + b"x", "SHA-256"),
                                              (struct.pack("<f", float("inf")), struct.pack("<f", float("inf")), "non-finite")):
                manifest["sha256"] = hashlib.sha256(hash_data).hexdigest()
                path.write_text(json.dumps(manifest), encoding="utf-8")
                path.with_suffix(".bin").write_bytes(value)
                with self.assertRaisesRegex(ValueError, message):
                    embed_model(path, path.parent / "generated", "coff-x64")
                self.assertFalse((path.parent / "generated").exists())

    def test_nonfinite_binary16_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary).resolve() / "test_dense.json"
            data = struct.pack("<e", float("nan"))
            manifest = {"formatVersion": 1, "layout": "dense", "sha256": hashlib.sha256(data).hexdigest(),
                        "arrays": [{"name": "weights", "type": "binary16", "shape": [1], "container": "array"}]}
            path.write_text(json.dumps(manifest), encoding="utf-8")
            path.with_suffix(".bin").write_bytes(data)
            with self.assertRaisesRegex(ValueError, "non-finite"):
                read_model(path)

    def test_invalid_data_is_rejected_before_outputs_are_created(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            path = root / "test_model.json"
            manifest = {
                "formatVersion": 1, "thresholdType": "float", "leafType": "float",
                "outputCount": 1,
                "constants": {"FeatureCount": 2, "TreeCount": 1, "Depth": 1,
                              "Scale": 1.0, "Bias": 0.0},
            }
            valid = struct.pack("<B3xfff", 1, 0.5, -1.0, 1.0)
            for data, hash_data, expected in (
                (valid[:-1], valid[:-1], "byte count"),
                (valid, valid + b"x", "SHA-256"),
                (bytes([2]) + valid[1:], bytes([2]) + valid[1:], "forbidden feature"),
                (valid[:4] + struct.pack("<f", float("nan")) + valid[8:],
                 valid[:4] + struct.pack("<f", float("nan")) + valid[8:], "non-finite"),
            ):
                with self.subTest(error=expected):
                    manifest["sha256"] = hashlib.sha256(hash_data).hexdigest()
                    path.write_text(json.dumps(manifest), encoding="utf-8")
                    path.with_suffix(".bin").write_bytes(data)
                    with self.assertRaisesRegex(ValueError, expected):
                        embed_model(path, root / "generated", "coff-x64")
                    self.assertFalse((root / "generated").exists())

    def test_unsupported_layout_combinations_are_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary).resolve() / "test_model.json"
            for layout, threshold_type, leaf_type, expected in (
                ("heap", "index8", "int16", "layout"),
                ("oblivious", "float", "int8", "threshold type"),
                ("oblivious", "index8", "float", "leaf type"),
                (None, "index8", "int8", "leaf type"),
            ):
                with self.subTest(error=expected, layout=layout):
                    manifest = {"formatVersion": 1, "thresholdType": threshold_type,
                                "leafType": leaf_type, "outputCount": 1, "borderCount": 1,
                                "constants": {"FeatureCount": 1, "TreeCount": 1, "Depth": 1,
                                              "Scale": 1.0, "Bias": 0.0}}
                    if layout:
                        manifest["layout"] = layout
                    path.write_text(json.dumps(manifest), encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, expected):
                        read_model(path)

    @staticmethod
    def write_float_heap(path, features, thresholds, leaves):
        data = struct.pack("<3B1x3f4f", *features, *thresholds, *leaves)
        path.write_text(json.dumps({
            "formatVersion": 1, "thresholdType": "float", "leafType": "float",
            "outputCount": 1, "sha256": hashlib.sha256(data).hexdigest(),
            "constants": {"FeatureCount": 2, "TreeCount": 1, "Depth": 2,
                          "Scale": 1.0, "Bias": 0.0},
        }), encoding="utf-8")
        path.with_suffix(".bin").write_bytes(data)

    def assert_compaction(self, path, layout, leaf_type, splits, leaves):
        _, manifest, arrays, data = read_model(path)
        values = {array[0]: unpack_array(data, array) for array in arrays}
        self.assertEqual((manifest.get("layout"), manifest["thresholdType"], manifest["leafType"]),
                         (layout, "index8", leaf_type))
        self.assertEqual(tuple(zip(values["features"],
                                   (values["borders"][values["border_offsets"][feature] + index]
                                    for feature, index in zip(values["features"],
                                                              values["thresholds"])))),
                         splits)
        scale = values["leaf_scales"][0]
        for quantized, leaf in zip(values["leaves"], leaves):
            self.assertLessEqual(abs(quantized * scale - leaf), 0.5 * scale)

    def test_compaction_keeps_thresholds_and_bounds_leaf_error(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary).resolve() / "test_model.json"
            features, thresholds = (1, 0, 1), (0.25, -2.0, 0.5)
            leaves = (-1.0, 0.75, 0.001, 3.0)
            self.write_float_heap(path, features, thresholds, leaves)
            compact_model(path, leaves="int16")
            self.assert_compaction(path, None, "int16", tuple(zip(features, thresholds)), leaves)
            with self.assertRaisesRegex(ValueError, "not symmetric"):
                compact_model(path, oblivious=True)

    def test_unloadable_compaction_leaves_source_unchanged(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary).resolve() / "test_model.json"
            self.write_float_heap(path, (1, 0, 0), (0.25, -2.0, -2.0), (-1.0, 0.75, 0.001, 3.0))
            source = (path.read_bytes(), path.with_suffix(".bin").read_bytes())
            for options, expected in (({"oblivious": True}, "int8 or int16 leaves"),
                                      ({"leaves": "int8"}, "oblivious layout")):
                with self.subTest(options=options):
                    with self.assertRaisesRegex(ValueError, expected):
                        compact_model(path, **options)
                    self.assertEqual((path.read_bytes(), path.with_suffix(".bin").read_bytes()),
                                     source)

    def test_oblivious_compaction_maps_heap_levels_to_leaf_bits(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary).resolve() / "test_model.json"
            leaves = (-1.0, 0.75, 0.001, 3.0)
            self.write_float_heap(path, (1, 0, 0), (0.25, -2.0, -2.0), leaves)
            compact_model(path, oblivious=True, leaves="int8")
            # The deepest heap level is oblivious split 0, the low bit of the leaf index.
            self.assert_compaction(path, "oblivious", "int8", ((0, -2.0), (1, 0.25)), leaves)


if __name__ == "__main__":
    unittest.main()
