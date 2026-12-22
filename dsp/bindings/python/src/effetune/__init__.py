"""EffeTune Python DSP library."""

from copy import deepcopy
from importlib.metadata import PackageNotFoundError, version

from . import midi
from ._base import Effect
from ._generated_effects import *  # noqa: F403
from ._generated_effects import EFFECT_METADATA as _INTERNAL_EFFECT_METADATA
from ._generated_effects import __all__ as _generated_all
from .assets import AssetData, AssetResolver, ConvolutionPath
from .bundle import Bundle
from .chain import Chain, Stream
from .errors import (
    AssetError,
    EffectError,
    EffeTuneError,
    EffeTuneRuntimeError,
    StateError,
    ValidationError,
)
from .graph import Graph, GraphStream
from .graph_document import (
    send_return_graph_document,
    wet_dry_graph_document,
)
from .presets import LegacyImportReport, import_legacy_preset
from .soundfont import SoundFontBank
from .telemetry import (
    AnalogMeterTelemetryChannel,
    AnalogMeterTelemetryFrame,
    AnalogMeterTelemetryProgram,
    LevelTelemetryChannel,
    LevelTelemetryFrame,
    NoteSpectrogramTelemetryFrame,
    NoteSpectrogramRevision,
    NoteTimbreTelemetryFrame,
    NoteChordKeyTelemetryFrame,
    OscilloscopeTelemetryFrame,
    PitchMeterTelemetryFrame,
    RhythmAnalyzerTelemetryEvent,
    RhythmAnalyzerDrumTelemetryEvent,
    RhythmAnalyzerTelemetryBeat,
    RhythmAnalyzerTelemetryFrame,
    SpectrogramHqTelemetryFrame,
    SpectrogramTelemetryFrame,
    SpectrumHqTelemetryFrame,
    SpectrumTelemetryFrame,
    StereoTelemetryFrame,
    TelemetryFrame,
    TonalBalanceEQTelemetryFrame,
    TuningMeterTelemetryFrame,
)

# Keep mutable public catalog data isolated from runtime validation metadata.
EFFECT_METADATA = deepcopy(_INTERNAL_EFFECT_METADATA)

try:
    __version__ = version("effetune")
except PackageNotFoundError:
    # An unpacked source tree has no installed distribution metadata.
    __version__ = "0+source"

__all__ = [
    "AnalogMeterTelemetryChannel",
    "AnalogMeterTelemetryFrame",
    "AnalogMeterTelemetryProgram",
    "AssetData",
    "AssetError",
    "AssetResolver",
    "Bundle",
    "Chain",
    "ConvolutionPath",
    "Effect",
    "EffectError",
    "EffeTuneError",
    "EffeTuneRuntimeError",
    "Graph",
    "GraphStream",
    "LegacyImportReport",
    "LevelTelemetryChannel",
    "LevelTelemetryFrame",
    "NoteSpectrogramTelemetryFrame",
    "NoteSpectrogramRevision",
    "NoteTimbreTelemetryFrame",
    "NoteChordKeyTelemetryFrame",
    "OscilloscopeTelemetryFrame",
    "PitchMeterTelemetryFrame",
    "RhythmAnalyzerTelemetryEvent",
    "RhythmAnalyzerDrumTelemetryEvent",
    "RhythmAnalyzerTelemetryBeat",
    "RhythmAnalyzerTelemetryFrame",
    "SoundFontBank",
    "SpectrogramHqTelemetryFrame",
    "SpectrogramTelemetryFrame",
    "SpectrumHqTelemetryFrame",
    "SpectrumTelemetryFrame",
    "StereoTelemetryFrame",
    "StateError",
    "Stream",
    "TelemetryFrame",
    "TonalBalanceEQTelemetryFrame",
    "TuningMeterTelemetryFrame",
    "ValidationError",
    "__version__",
    "import_legacy_preset",
    "midi",
    "send_return_graph_document",
    "wet_dry_graph_document",
    *_generated_all,
]
