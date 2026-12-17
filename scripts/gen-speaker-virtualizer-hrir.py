#!/usr/bin/env python3
"""Generate the Speaker Virtualizer data (development only, requires h5py and NumPy).

From https://zenodo.org/records/12092466 download LICENSE.txt and the
*_HRIR_SOFA.zip archives. Put the license and extracted 48 kHz .sofa
files together, then run python scripts/gen-speaker-virtualizer-hrir.py DIR.
"""

import argparse
import base64
from hashlib import sha256
import json
from pathlib import Path

import h5py
import numpy as np


SOURCE = "https://zenodo.org/records/12092466/files/"
ANGLES = [20, 30, 40, 50, 60]
OUTPUT = Path(__file__).resolve().parents[1] / "js/speaker-virtualizer"
SOFA_SHA256 = {
    "D1": "9af7cb19531e52fb7ae8ec92621e6ab62b1d5fe584b3742be36699a0ddb0ccd4",
    "D2": "bb4f3d4126e686f438c4dcd8c11541e62393c0d90db1da6f17d1dd13d01c8ef7",
    "H3": "55a4c119a89f1eb35799d0f23a1ef2cf4676042beff9386d84c74a767806d24e",
    "H4": "971cf51703eea1ffa24819130f77de45e64b25213be67d4ca19c80cf80a99b69",
    "H5": "9505d17ab92fbb9af3904ba7b3e0166a10820cfb556b3c9e99a15cf619baa634",
    "H6": "785738cb0285a224d898d3f1cf84a81aaf6843c6ddefcdde7dcaaf9b772f5f80",
    "H7": "7274886c6f5cd7f2d1dbc41e5f0aede8748af812038a82cf52e90326946b4b52",
    "H8": "58f23f78c39c30389c7bb1d95c7737b8d2210e76462d05aa6763ed257fa05979",
    "H9": "751ff726d7e2da72257357ffc910f0bae1cc88ee588f4b436a39f8c4af650c1f",
    "H10": "b48cf93b1b3919fa61a787242c75763fad2a4b0ee3464e53e165ba12a9720fde",
    "H11": "f6c57499831ffbb9ca1e35c0342655d52d42b2182a2f34ecf1238e5eb7aa2ec0",
    "H12": "4f340638a34b41b00475900fa245ebe095d145f34d78f5982a23ca9cc87a85e9",
    "H13": "beb0d077c7a9dac5ecba74f672c5ab88eb88f75ca1d7d72d212bccb1ff6b411e",
    "H14": "138534b11963beeffd6383eee936e64c876084c2d9eea75e3f891dd487a61958",
    "H15": "b0fe2ffda2d197330f0f55da9bfed61569d456784bb2b09f552c55ffacc88297",
    "H16": "ac427c44eefa5b01891fe0d368807ee55710a13e67a56c45f2300db8ed0499b6",
    "H17": "98a26916ecf28baa568771d7c54af57707753e9e6af17ea1399b9471a14bd84a",
    "H18": "eb5bdf43a3d94f4cf8a533b560c11e0927ee08eb69d4b758e69193a42c12ba8d",
    "H19": "d28380500d40f428af702d90dbfdcef86328071796d45adf4a5822d88f49167c",
    "H20": "0377272defbf45f1f098c2fc0256fc4a9aa022545033ac9c80ea661403f61181",
}
LICENSE_SHA256 = "49bbe9114e49214df2ccc324cb3ac8d1d1aa1c3a0947f94c286765e86647b32e"
NOTICE = """SADIE II Database, AudioLab, University of York
Copyright 2018, University of York
Armstrong, Thresh, Murphy, Kearney
https://doi.org/10.5281/zenodo.12092466
Applied Sciences 8(11), 2029 (2018), https://doi.org/10.3390/app8112029
Licensed under the Apache License, Version 2.0.

EffeTune extracts selected horizontal directions from the 48 kHz responses
and quantizes the original windowed signals to 16 bits per sample. At run
time, Speaker Virtualizer separates minimum-phase responses and delays,
adjusts timing, applies optional equalization and room reflections with
reverberation, normalizes level and resamples for playback as needed.

"""


def verify(path, digest):
    if sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Unexpected SHA-256 for {path.name}")


def extract(path):
    with h5py.File(path, "r") as sofa:
        azimuth, elevation, _ = sofa["SourcePosition"][:].T
        paths = []
        for angle in ANGLES:
            # SOFA azimuth increases to the left. For each speaker, keep both
            # measured ears in order, giving LL, LR, RL, RR for each angle.
            for direction in (angle, 360 - angle):
                index, = np.flatnonzero((elevation == 0) & (azimuth == direction))
                paths.append(sofa["Data.IR"][index])
    # Keep all 256 taps. Both edges contain signal and were windowed at source.
    samples = np.stack(paths)
    scale = float(np.max(np.abs(samples))) / 32767
    pcm = np.rint(samples / scale).astype("<i2")
    return scale, base64.b64encode(pcm.tobytes()).decode("ascii")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    directory = parser.parse_args().directory
    license_file = directory / "LICENSE.txt"
    verify(license_file, LICENSE_SHA256)
    data = {"sampleRate": 48000, "angles": ANGLES, "taps": 256, "heads": []}
    provenance = {
        "generator": "scripts/gen-speaker-virtualizer-hrir.py",
        "generator_sha256": sha256(Path(__file__).read_text(encoding="utf-8").encode()).hexdigest(),
        "dataset": "SADIE II",
        "license": SOURCE + "LICENSE.txt",
        "license_sha256": LICENSE_SHA256,
        "sample_rate_hz": data["sampleRate"],
        "angles_degrees_per_side": ANGLES,
        "taps": data["taps"],
        "encoding": "Base64 signed int16 LE, one scale per head, planar LL LR RL RR per angle",
        "heads": [],
    }
    for subject, digest in SOFA_SHA256.items():
        filename = f"{subject}_48K_24bit_256tap_FIR_SOFA.sofa"
        path = directory / filename
        verify(path, digest)
        scale, samples = extract(path)
        if subject.startswith("H"):
            number = int(subject[1:]) - 2
            head_id, label = f"s{number}", f"Subject {number}"
        else:
            label = {"D1": "KU100", "D2": "KEMAR"}[subject]
            head_id = label.lower()
        data["heads"].append({"id": head_id, "label": label, "scale": scale, "samples": samples})
        provenance["heads"].append({
            "id": head_id, "subject": subject, "url": SOURCE + f"{subject}_HRIR_SOFA.zip",
            "file": filename, "sha256": digest,
        })

    module = (
        "// Generated by scripts/gen-speaker-virtualizer-hrir.py.\n"
        "//! Modified SADIE II data (selected directions, 16-bit quantization).\n"
        "//! Copyright 2018, University of York. See SADIE-II.NOTICE.txt for Apache-2.0 terms.\n"
        f"export const HRIR_DATA = {json.dumps(data, indent=4)};\n"
    )
    (OUTPUT / "hrir-data.generated.js").write_bytes(module.encode())
    (OUTPUT / "hrir-data.provenance.json").write_bytes((json.dumps(provenance, indent=2) + "\n").encode())
    (OUTPUT / "SADIE-II.NOTICE.txt").write_bytes((NOTICE + license_file.read_text(encoding="utf-8")).encode())


if __name__ == "__main__":
    main()
