import json
from pathlib import Path
import platform
from statistics import median
from time import perf_counter

import effetune as et
import numpy as np


def main():
    cases = json.loads(Path(__file__).with_name("library-benchmark-cases.json").read_text(encoding="utf-8"))
    rate = cases["sampleRate"]
    frames = cases["frames"]
    stream_block_size = cases["streamBlockSize"]
    offline_block_size = cases["offlineBlockSize"]
    warmups = cases["warmups"]
    repetitions = cases["repetitions"]

    frame = np.arange(frames)
    audio = np.array([((frame * step % 128) - 64) / 256 for step in (3, 5)], dtype=np.float32)
    block = np.ascontiguousarray(audio[:, :stream_block_size])

    def measure(process_audio):
        durations = [process_audio() for _ in range(warmups + repetitions)]
        seconds = median(durations[warmups:])
        return {"medianSeconds": seconds, "realtimeFactor": frames / rate / seconds}

    results = []
    for workload, effects in cases["chains"].items():
        chain = et.Chain.from_preset({"version": 1, "chain": effects})

        def process_offline():
            start = perf_counter()
            output = chain.process(audio, sample_rate=rate, block_size=offline_block_size)
            seconds = perf_counter() - start
            assert output.shape == audio.shape
            assert np.isfinite(output[0, 0]) and output[0, 0] != audio[0, 0]
            return seconds

        def process_stream():
            with chain.stream(rate, channels=2, block_size=stream_block_size) as stream:
                start = perf_counter()
                for _ in range(0, frames, stream_block_size):
                    stream.process(block)
                return perf_counter() - start

        results.append({
            "variant": "native",
            "workload": workload,
            "offline": measure(process_offline),
            "streaming": measure(process_stream),
        })

    print(json.dumps({"python": platform.python_version(), "effetune": et.__version__,
                      "numpy": np.__version__, "results": results}, indent=2))


if __name__ == "__main__":
    main()
