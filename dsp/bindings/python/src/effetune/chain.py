"""Ordered serial offline and stateful streaming chains."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Mapping
import logging
from numbers import Integral
from typing import Any, Callable

import numpy as np

from ._base import Effect
from .assets import (
    AssetData,
    AssetResolver,
    resolve_asset,
    resolve_rate_divider,
    resolve_room_eq_topology,
    resolve_topology,
)
from .bundle import Bundle
from .errors import AssetError, EffeTuneRuntimeError, StateError, ValidationError
from .midi import _normalize_message
from .presets import LegacyImportReport, import_legacy_preset, load_preset_document
from .soundfont import SoundFontBank
from .telemetry import TelemetryFrame, _decode_telemetry_packet
from .validation import (
    asset_kind,
    effect_metadata,
    pack_parameter_bytes,
    pack_parameters,
    validate_audio,
    validate_block_size,
    validate_chain_document,
    validate_parameters,
    validate_positive_integer,
    validate_sample_rate,
    validate_seed,
    validate_bass_management,
)

_LOGGER = logging.getLogger(__name__)

_SOUND_FONT_MAX_BYTES = 1 << 30
_MIDI_EVENT_CAPACITY = 4096
_MIDI_RESET = 1
_NO_MIDI_EVENTS = np.zeros((0, 3), dtype=np.uint32)

_STREAM_RECONFIGURATION_PARAMETERS = {
    "BassManagement": frozenset({"phase", "taps", "roles", "frequencies", "slopes", "routes", "routeInversions",
                                  "subs", "lfeFrequency", "lfeSlope", "lfeLowpass"}),
    "CrosstalkCancellation": frozenset({"latencyMode", "filterDelaySamples"}),
    "FIRCrossover": frozenset(
        {"bandCount", "latencyMode", "filterDelaySamples"}
    ),
    "FiveBandFIRPEQ": frozenset({"latencyMode", "filterDelaySamples"}),
    "GroupDelayEQ": frozenset({"latencyMode", "filterDelaySamples"}),
    "GroupDelayPEQ": frozenset({"latencyMode", "filterDelaySamples"}),
    "HeadphoneEQ": frozenset({"latencyMode", "filterDelaySamples"}),
    "IRReverb": frozenset({"channelMode", "latency", "convolutionRate"}),
    "RoomEQ": frozenset({"latencyMode", "filterDelaySamples"}),
}


def _validate_stream_parameter_update(
    effect_type: str, parameters: Mapping[str, Any]
) -> None:
    restricted = _STREAM_RECONFIGURATION_PARAMETERS.get(effect_type)
    if restricted is None:
        return
    rejected = sorted(restricted.intersection(parameters))
    if rejected:
        names = ", ".join(rejected)
        raise ValidationError(
            f"{effect_type} parameter(s) {names} cannot be updated while a stream "
            "is open; create a new stream with the updated effect"
        )


def _bass_management_asset(effect, asset, channels):
    p = effect.parameters
    inputs = [ch for ch, role in enumerate(p["roles"])
              if role == 1 or (role == 2 and p["lfeLowpass"])]
    expected = tuple((ch, ch, index) for index, ch in enumerate(inputs))
    if asset.topology == "automatic":
        asset = AssetData(asset.samples, asset.sample_rate, kind=asset.kind,
                          topology="matrix", paths=expected, input_count=channels)
    actual = tuple((path.input_slot, path.output_slot, path.ir_channel) for path in asset.paths)
    if (asset.samples.shape != (len(inputs), int(p["taps"]))
            or actual != expected or asset.input_count > channels):
        raise AssetError(
            "BassManagement requires one diagonal low-pass filter per Managed "
            "or filtered LFE input, matching the selected tap count"
        )
    return AssetData(asset.samples, asset.sample_rate, kind=asset.kind,
                     topology=asset.topology, paths=asset.paths, input_count=channels)


def _stage_sound_font(
    native: Any,
    native_index: int,
    label: str,
    bank: SoundFontBank,
    sample_rate: float,
    processing_channels: int,
    max_frames: int,
) -> None:
    """Upload a prepared bank and publish all of its pages as resident (same rule as JS)."""
    from ._native import sound_font_footprint

    # The native call copies the bytes into its own staging memory, so no copy is needed here.
    payload = np.frombuffer(bank.payload, dtype=np.uint8)
    try:
        footprint = int(
            sound_font_footprint(payload, sample_rate, processing_channels, max_frames)
        )
    except Exception as error:
        raise AssetError(
            f"{label} cannot prepare its SoundFont bank for these audio settings. "
            "Prepare the bank again with this version of EffeTune DSP."
        ) from error
    if footprint > _SOUND_FONT_MAX_BYTES:
        raise AssetError(
            f"{label} needs more than 1 GiB of memory for its SoundFont bank. "
            "Choose a smaller SoundFont or fewer channels."
        )
    try:
        native.set_sound_font(native_index, payload, processing_channels, footprint)
        if bank.pages:
            native.configure_sample_stream(native_index)
            for page in bank.pages:
                native.publish_sample_page(
                    native_index, page.sample, page.page_index, page.pcm, page.frames, page.channels
                )
    except Exception as error:
        raise AssetError(f"{label} could not load its SoundFont bank.") from error


def _canonicalize_processing_parameters(
    effect_type: str, parameters: Mapping[str, Any]
) -> dict[str, Any]:
    canonical = dict(parameters)
    if (
        effect_type in ("NoteSpectrogram", "PitchMeter")
        and canonical["minimumMidi"] > canonical["maximumMidi"]
    ):
        canonical["minimumMidi"], canonical["maximumMidi"] = (
            canonical["maximumMidi"],
            canonical["minimumMidi"],
        )
    elif (
        effect_type == "AutoFilter"
        and canonical["minimumFrequency"] > canonical["maximumFrequency"]
    ):
        canonical["minimumFrequency"], canonical["maximumFrequency"] = (
            canonical["maximumFrequency"],
            canonical["minimumFrequency"],
        )
    elif (
        effect_type == "RhythmAnalyzer"
        and canonical["maximumBpm"] < canonical["minimumBpm"] * 1.25
    ):
        # Max BPM >= 1.25 x Min BPM keeps the tempo search range non-degenerate (same rule as the effect).
        canonical["maximumBpm"] = canonical["minimumBpm"] * 1.25
    elif effect_type == "Chorus" and canonical["depth"] > canonical["delay"]:
        canonical["depth"] = canonical["delay"]
    elif (
        effect_type == "FrequencyShifter"
        and canonical["minimumShift"] > canonical["maximumShift"]
    ):
        canonical["minimumShift"], canonical["maximumShift"] = (
            canonical["maximumShift"],
            canonical["minimumShift"],
        )
    elif effect_type in (
        "MultibandCompressor", "MultibandExpander", "MultibandBalance",
        "MultibandTransient", "MultibandSaturation",
    ):
        count = 2 if effect_type in (
            "MultibandTransient", "MultibandSaturation"
        ) else 4
        for index in range(2, count + 1):
            key = f"frequency{index}"
            canonical[key] = max(canonical[key], canonical[f"frequency{index - 1}"])
    return canonical


def _effect_channels(
    channel: str, channels: int, effect_type: str | None = None
) -> int:
    count = _selected_channel_count(channel, channels)
    if effect_type == "AdaptivePredictionEffect" and count > 2:
        raise ValidationError(
            "AdaptivePredictionEffect processes one or two channels; "
            "select stereo or a single channel."
        )
    if effect_type in {"JustIntonation", "ModeSwap", "PitchCorrection", "HarmonicEQ", "F0Saturation"} and channels > 1 and count != 2:
        raise ValidationError(f"{effect_type} requires mono audio or a stereo pair.")
    return count


def _selected_channel_count(channel: str, channels: int) -> int:
    if channel == "all":
        return channels
    if channel == "stereo":
        return min(channels, 2)
    if channel == "left":
        return 1
    if channel == "right":
        if channels < 2:
            raise ValidationError("the right channel is unavailable in mono audio")
        return 1
    if channel.isdigit() and 1 <= int(channel) <= 16:
        if int(channel) > channels:
            raise ValidationError(
                f"channel {channel} is unavailable in {channels}-channel audio"
            )
        return 1
    required = {"34": 4, "56": 6, "78": 8, "910": 10, "1112": 12, "1314": 14, "1516": 16}.get(channel)
    if required is not None:
        if channels < required:
            raise ValidationError(
                f"channel pair {channel} is unavailable in {channels}-channel audio"
            )
        return 2
    raise ValidationError(f"unsupported effect channel: {channel}")


def _native_effect_channel(channel: str, channels: int) -> str:
    if channel == "stereo" and channels == 1:
        return "left"
    return channel


class Chain:
    """An ordered serial chain of semantic effects."""

    def __init__(
        self,
        effects: Iterable[Effect] = (),
        *,
        asset_resolver: AssetResolver | None = None,
    ) -> None:
        try:
            values = list(effects)
        except TypeError as error:
            raise ValidationError("effects must be an iterable of Effect objects") from error
        if any(not isinstance(effect, Effect) for effect in values):
            raise ValidationError("every chain entry must be an Effect")
        ids = [effect.id for effect in values if effect.id is not None]
        if len(ids) != len(set(ids)):
            duplicate = next(effect_id for effect_id in ids if ids.count(effect_id) > 1)
            raise ValidationError(f"duplicate effect id: {duplicate}")
        self.effects = tuple(values)
        self.asset_resolver = asset_resolver

    def to_dict(self) -> dict[str, Any]:
        return {"version": 1, "chain": [effect.to_dict() for effect in self.effects]}

    @classmethod
    def from_preset(
        cls, source: Any, *, asset_resolver: AssetResolver | None = None
    ) -> "Chain":
        document = load_preset_document(source)
        return cls(validate_chain_document(document), asset_resolver=asset_resolver)

    @classmethod
    def from_legacy_preset(
        cls, source: Any, *, asset_resolver: AssetResolver | None = None
    ) -> tuple["Chain", LegacyImportReport]:
        document, report = import_legacy_preset(source)
        return cls(validate_chain_document(document), asset_resolver=asset_resolver), report

    @classmethod
    def from_bundle(cls, source: str) -> "Chain":
        bundle = Bundle.load(source)
        return cls.from_preset(bundle.chain_document, asset_resolver=bundle.resolver)

    def process(
        self,
        audio: np.ndarray,
        *,
        sample_rate: float,
        seed: int = 0,
        block_size: int = 128,
        asset_resolver: AssetResolver | None = None,
        on_telemetry: Callable[[TelemetryFrame], None] | None = None,
    ) -> np.ndarray:
        """Return a processed copy using fresh state for every call."""
        source = validate_audio(audio)
        rate = validate_sample_rate(sample_rate)
        block = validate_block_size(block_size)
        initial_seed = validate_seed(seed)
        if on_telemetry is not None and not callable(on_telemetry):
            raise ValidationError("on_telemetry must be callable")
        resolver = asset_resolver if asset_resolver is not None else self.asset_resolver
        if not self.effects:
            return source.copy(order="C")
        output = np.empty_like(source, order="C")
        with self.stream(
            rate,
            channels=source.shape[0],
            block_size=block,
            seed=initial_seed,
            asset_resolver=resolver,
            on_telemetry=on_telemetry,
        ) as stream:
            for start in range(0, source.shape[1], block):
                end = min(start + block, source.shape[1])
                output[:, start:end] = stream.process(
                    np.ascontiguousarray(source[:, start:end])
                )
        return output

    def __call__(
        self, audio: np.ndarray, sample_rate: float, **options: Any
    ) -> np.ndarray:
        return self.process(audio, sample_rate=sample_rate, **options)

    def latency_samples(
        self,
        sample_rate: float,
        *,
        channels: int = 2,
        block_size: int = 128,
        asset_resolver: AssetResolver | None = None,
    ) -> int:
        """Report the aggregate chain latency without processing audio.

        The chain is prepared exactly as :meth:`stream` prepares it, the
        reported latency is read, and the native resources are released before
        returning, so offline :meth:`process` callers can phase-align their
        output without opening a stream of their own. ``channels`` selects the
        channel layout the effects are configured for and defaults to stereo;
        latency is reported for that layout.
        """
        with self.stream(
            sample_rate,
            channels=channels,
            block_size=block_size,
            asset_resolver=asset_resolver,
        ) as stream:
            return stream.latency_samples

    def stream(
        self,
        sample_rate: float,
        *,
        channels: int,
        block_size: int = 128,
        seed: int = 0,
        asset_resolver: AssetResolver | None = None,
        on_telemetry: Callable[[TelemetryFrame], None] | None = None,
    ) -> "Stream":
        return Stream(
            self,
            sample_rate=sample_rate,
            channels=channels,
            block_size=block_size,
            seed=seed,
            asset_resolver=(
                asset_resolver if asset_resolver is not None else self.asset_resolver
            ),
            on_telemetry=on_telemetry,
        )


class Stream:
    """Stateful chain processing context."""

    def __init__(
        self,
        chain: Chain,
        *,
        sample_rate: float,
        channels: int,
        block_size: int,
        seed: int,
        asset_resolver: AssetResolver | None,
        on_telemetry: Callable[[TelemetryFrame], None] | None,
    ) -> None:
        self.sample_rate = validate_sample_rate(sample_rate)
        self.channels = validate_positive_integer(channels, "channels")
        if self.channels > 16:
            raise ValidationError("channels must be at most 16")
        self.block_size = validate_block_size(block_size)
        self.seed = validate_seed(seed)
        if on_telemetry is not None and not callable(on_telemetry):
            raise ValidationError("on_telemetry must be callable")
        self._closed = False
        self._native: Any | None = None
        self._telemetry_callbacks: set[Callable[[TelemetryFrame], None]] = set()
        self._telemetry_nodes: dict[int, tuple[str, str | None, int]] = {}
        self._telemetry_pending_dropped = 0
        self._dropped_telemetry_frames = 0
        self._event_effects: dict[
            str, tuple[int, Effect, np.ndarray, np.ndarray | None, int]
        ] = {}
        self._current_parameters: dict[str, dict[str, Any]] = {}
        self._processing_parameters: dict[str, dict[str, Any]] = {}
        # MIDI-driven effects in chain order: (effect id or None, native index).
        self._midi_nodes: list[tuple[str | None, int]] = []
        self._midi_clock = 0
        self._next_note_id = 1

        enabled = [(index, effect) for index, effect in enumerate(chain.effects) if effect.enabled]
        resolved_assets: dict[int, Any] = {}
        processing_channels: dict[int, int] = {}
        for index, effect in enabled:
            if effect.effect_type == "BassManagement":
                validate_bass_management(effect.parameters, effect.channel, effect.assets, self.channels)
            processing_channels[index] = _effect_channels(
                effect.channel, self.channels, effect.effect_type
            )
            metadata = effect_metadata(effect.effect_type)
            rates = metadata.get("sampleRates")
            if rates and self.sample_rate not in rates:
                supported = ", ".join(str(value) for value in rates)
                raise ValidationError(
                    f"{effect.effect_type} supports these sample rates: {supported}"
                )
            for name, reference in effect.assets.items():
                label = effect.id or f"{effect.effect_type} at index {index}"
                resolved_assets[index] = resolve_asset(
                    reference, asset_resolver, label, asset_kind(effect.effect_type, name)
                )

        if not enabled:
            if on_telemetry is not None:
                self.subscribe(on_telemetry)
            return
        try:
            from ._native import _NativeChain

            native = _NativeChain(
                self.sample_rate, self.channels, max(32, self.block_size)
            )
            initial_parameter_bytes: list[tuple[int, np.ndarray, int]] = []
            for index, effect in enabled:
                processing_parameters = _canonicalize_processing_parameters(
                    effect.effect_type, effect.parameters
                )
                processing_effect = Effect(
                    effect.effect_type, parameters=processing_parameters, assets=effect.assets
                )
                packed, layout_hash, internal_type = pack_parameters(processing_effect)
                packed_bytes = pack_parameter_bytes(effect)
                native_index = native.add_effect(
                    internal_type,
                    packed,
                    layout_hash,
                    self.seed,
                    _native_effect_channel(effect.channel, self.channels),
                )
                self._telemetry_nodes[native_index + 1] = (
                    effect.effect_type,
                    effect.id,
                    index,
                )
                if packed_bytes is not None:
                    initial_parameter_bytes.append(
                        (native_index, packed_bytes, layout_hash)
                    )
                if isinstance(resolved_assets.get(index), SoundFontBank):
                    _stage_sound_font(
                        native,
                        native_index,
                        effect.id or f"{effect.effect_type} at index {index}",
                        resolved_assets[index],
                        self.sample_rate,
                        processing_channels[index],
                        max(32, self.block_size),
                    )
                    self._midi_nodes.append((effect.id, native_index))
                elif effect.assets:
                    asset = resolved_assets[index]
                    effect_channels = processing_channels[index]
                    if effect.effect_type == "IRReverb":
                        topology = resolve_topology(
                            asset, effect_channels, effect.parameters["channelMode"]
                        )
                        head_block = int(effect.parameters["latency"])
                        divider = resolve_rate_divider(
                            asset.sample_rate,
                            self.sample_rate,
                            effect.parameters["convolutionRate"],
                            head_block,
                        )
                    elif effect.effect_type == "BassManagement":
                        asset = _bass_management_asset(effect, asset, effect_channels)
                        topology = resolve_topology(asset, effect_channels, "matrix")
                        divider = 1
                        head_block = 128
                    elif effect.effect_type == "FIRCrossover":
                        band_count = int(effect.parameters["bandCount"])
                        expected_paths = tuple(
                            (input_slot, band * 2 + input_slot, band)
                            for band in range(band_count)
                            for input_slot in range(2)
                        )
                        if asset.topology == "automatic":
                            asset = AssetData(
                                asset.samples,
                                asset.sample_rate,
                                kind=asset.kind,
                                topology="matrix",
                                paths=expected_paths,
                                input_count=2,
                            )
                        topology = resolve_topology(asset, effect_channels, "matrix")
                        divider = 1
                        head_block = int(effect.parameters["latencyMode"])
                        actual_paths = tuple(
                            (path.input_slot, path.output_slot, path.ir_channel)
                            for path in asset.paths
                        )
                        if (
                            (effect_channels < 4 or effect_channels > 16 or effect_channels % 2 != 0)
                            or asset.samples.shape[0] != band_count
                            or band_count * 2 > effect_channels
                            or asset.input_count != 2
                            or actual_paths != expected_paths
                        ):
                            raise AssetError(
                                f"{effect.id or effect.effect_type} requires an even number of "
                                "processing channels from 4 to 16 and one matrix filter "
                                "channel per band"
                            )
                    elif effect.effect_type == "CrosstalkCancellation":
                        topology = resolve_topology(asset, effect_channels, "trueStereo")
                        divider = 1
                        head_block = int(effect.parameters["latencyMode"])
                    elif effect.effect_type == "RoomEQ":
                        topology = resolve_room_eq_topology(asset, effect_channels)
                        divider = 1
                        head_block = int(effect.parameters["latencyMode"])
                    else:
                        topology = resolve_topology(asset, effect_channels, "mono")
                        divider = 1
                        head_block = int(effect.parameters["latencyMode"])
                    if divider == 1 and abs(asset.sample_rate - self.sample_rate) >= 0.5:
                        raise AssetError(
                            f"{effect.id or effect.effect_type} requires filter "
                            "coefficients at the processing sample rate"
                        )
                    paths = np.asarray(
                        [
                            (path.input_slot, path.output_slot, path.ir_channel)
                            for path in asset.paths
                        ],
                        dtype=np.uint32,
                    ).reshape((-1, 3))
                    try:
                        native.set_ir(
                            native_index,
                            asset.samples,
                            int(asset.sample_rate),
                            topology,
                            head_block,
                            divider,
                            paths,
                            int(asset.input_count or 0),
                            effect_channels,
                        )
                    except Exception as error:
                        raise AssetError(
                            f"{effect.id or effect.effect_type} convolution asset "
                            "could not be staged within the 32 MiB native asset limit"
                        ) from error
                if effect.id is not None:
                    self._event_effects[effect.id] = (
                        native_index,
                        effect,
                        packed.copy(),
                        packed_bytes.copy() if packed_bytes is not None else None,
                        layout_hash,
                    )
                    self._current_parameters[effect.id] = dict(effect.parameters)
                    self._processing_parameters[effect.id] = processing_parameters
            native.finish()
            for native_index, packed_bytes, layout_hash in initial_parameter_bytes:
                native.set_effect_parameter_bytes(
                    native_index, packed_bytes, layout_hash
                )
            self._native = native
            self._reset_midi()
            if on_telemetry is not None:
                self.subscribe(on_telemetry)
        except (AssetError, ValidationError):
            raise
        except Exception as error:
            raise EffeTuneRuntimeError("the native DSP chain could not be prepared") from error

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def latency_samples(self) -> int:
        """Report the aggregate latency of the configured serial chain."""
        if self._closed:
            raise StateError("cannot inspect a closed stream")
        if self._native is None:
            return 0
        try:
            return int(self._native.latency_samples())
        except Exception as error:
            raise EffeTuneRuntimeError("native DSP latency could not be read") from error

    @property
    def dropped_telemetry_frames(self) -> int:
        """Return the number of telemetry frames lost during this stream."""
        if self._closed:
            raise StateError("cannot inspect a closed stream")
        return self._dropped_telemetry_frames

    def subscribe(
        self, callback: Callable[[TelemetryFrame], None]
    ) -> Callable[[], bool]:
        """Subscribe to decoded analyzer observations."""
        if self._closed:
            raise StateError("cannot subscribe to a closed stream")
        if not callable(callback):
            raise ValidationError("telemetry callback must be callable")
        was_empty = not self._telemetry_callbacks
        self._telemetry_callbacks.add(callback)
        if was_empty and self._native is not None:
            try:
                self._native.set_telemetry_enabled(True)
            except Exception as error:
                self._telemetry_callbacks.remove(callback)
                raise EffeTuneRuntimeError(
                    "native DSP telemetry could not be enabled"
                ) from error
        return lambda: self.unsubscribe(callback)

    def unsubscribe(self, callback: Callable[[TelemetryFrame], None]) -> bool:
        """Remove a telemetry callback."""
        if self._closed:
            raise StateError("cannot unsubscribe from a closed stream")
        if callback not in self._telemetry_callbacks:
            return False
        self._telemetry_callbacks.remove(callback)
        if not self._telemetry_callbacks and self._native is not None:
            try:
                self._native.set_telemetry_enabled(False)
            except Exception as error:
                raise EffeTuneRuntimeError(
                    "native DSP telemetry could not be disabled"
                ) from error
        return True

    def process(
        self, audio: np.ndarray, *, events: Iterable[Mapping[str, Any]] = ()
    ) -> np.ndarray:
        if self._closed:
            raise StateError("cannot process a closed stream")
        source = validate_audio(audio, channels=self.channels)
        parameter_events, midi_events = self._prepare_events(events, source.shape[1])
        output = source.copy(order="C")
        if self._native is None:
            if parameter_events:
                raise ValidationError("parameter events require an enabled effect with an id")
            return output
        segments = self._plan_segments(output.shape[1], parameter_events, midi_events)
        try:
            for start, end, segment_parameter_events, segment_midi_events in segments:
                for (
                    _,
                    effect_id,
                    native_index,
                    packed,
                    packed_bytes,
                    layout_hash,
                    parameters,
                    processing_parameters,
                ) in segment_parameter_events:
                    self._native.set_effect_parameters(
                        native_index, packed, layout_hash
                    )
                    if packed_bytes is not None:
                        self._native.set_effect_parameter_bytes(
                            native_index, packed_bytes, layout_hash
                        )
                    self._current_parameters[effect_id] = parameters
                    self._processing_parameters[effect_id] = processing_parameters
                self._process_segment(output, start, end, segment_midi_events)
        except Exception as error:
            raise EffeTuneRuntimeError("native DSP processing failed") from error
        return output

    def _prepare_events(
        self, events: Iterable[Mapping[str, Any]], frames: int
    ) -> tuple[
        list[
            tuple[
                int,
                str,
                int,
                np.ndarray,
                np.ndarray | None,
                int,
                dict[str, Any],
                dict[str, Any],
            ]
        ],
        list[tuple[int, str, tuple[int, int, int]]],
    ]:
        """Validate events and split them into parameter events and MIDI events."""
        try:
            supplied = list(events)
        except TypeError as error:
            raise ValidationError("events must be an iterable of event objects") from error
        midi_effect_ids = {effect_id for effect_id, _ in self._midi_nodes if effect_id is not None}
        midi_events: list[tuple[int, str, tuple[int, int, int]]] = []
        previous_frame = 0
        prepared: list[
            tuple[
                int,
                str,
                int,
                np.ndarray,
                np.ndarray | None,
                int,
                dict[str, Any],
                dict[str, Any],
            ]
        ] = []
        working_parameters = {
            effect_id: dict(parameters)
            for effect_id, parameters in self._current_parameters.items()
        }
        working_processing_parameters = {
            effect_id: dict(parameters)
            for effect_id, parameters in self._processing_parameters.items()
        }
        pending_patches: dict[
            str, tuple[int, dict[str, Any], dict[str, Any]]
        ] = {}
        for index, event in enumerate(supplied):
            if not isinstance(event, Mapping) or set(event) not in (
                {"frame", "effectId", "parameters"},
                {"frame", "effectId", "midi"},
            ):
                raise ValidationError(
                    f"events[{index}] requires frame, effectId, and either parameters or midi"
                )
            frame = event["frame"]
            if (
                isinstance(frame, bool)
                or not isinstance(frame, Integral)
                or not 0 <= int(frame) < frames
            ):
                raise ValidationError(
                    f"events[{index}].frame must be an integer from 0 to {frames - 1}"
                )
            if int(frame) < previous_frame:
                raise ValidationError("events must be ordered by frame")
            previous_frame = int(frame)
            effect_id = event["effectId"]
            if "midi" in event:
                if not isinstance(effect_id, str) or effect_id not in midi_effect_ids:
                    raise ValidationError(
                        f"events[{index}].effectId must identify an enabled MIDI-driven "
                        "effect such as SoundFontPlayer"
                    )
                message = _normalize_message(event["midi"], f"events[{index}]")
                if message is not None:
                    midi_events.append((int(frame), effect_id, message))
                continue
            if not isinstance(effect_id, str) or effect_id not in self._event_effects:
                raise ValidationError(
                    f"events[{index}].effectId must identify an enabled effect"
                )
            native_index, effect, _, _, _ = self._event_effects[effect_id]
            parameters = event["parameters"]
            if not isinstance(parameters, Mapping):
                raise ValidationError(
                    f"events[{index}].parameters must be an object"
                )
            _validate_stream_parameter_update(effect.effect_type, parameters)
            merged = dict(working_parameters[effect_id])
            merged.update(parameters)
            validated = validate_parameters(effect.effect_type, merged)
            working_parameters[effect_id] = validated

            pending = pending_patches.get(effect_id)
            if pending is None or pending[0] != int(frame):
                pending = (
                    int(frame),
                    dict(working_processing_parameters[effect_id]),
                    {},
                )
                pending_patches[effect_id] = pending
            pending[2].update(parameters)
            processing_merged = dict(pending[1])
            processing_merged.update(pending[2])
            processing_validated = _canonicalize_processing_parameters(
                effect.effect_type,
                validate_parameters(effect.effect_type, processing_merged),
            )
            working_processing_parameters[effect_id] = processing_validated
            event_effect = Effect(
                effect.effect_type,
                parameters=processing_validated,
                assets=effect.assets,
            )
            packed, layout_hash, _ = pack_parameters(event_effect)
            packed_bytes = pack_parameter_bytes(event_effect)
            prepared.append(
                (
                    int(frame),
                    effect_id,
                    native_index,
                    packed,
                    packed_bytes,
                    layout_hash,
                    validated,
                    processing_validated,
                )
            )
        return prepared, midi_events

    def _plan_segments(
        self, frames: int, parameter_events: list[Any], midi_events: list[Any]
    ) -> list[tuple[int, int, list[Any], list[Any]]]:
        """Split the call at block boundaries and parameter events; each MIDI event
        goes to the segment that contains its frame (same plan as the JavaScript binding)."""
        segments = []
        parameter_index = midi_index = start = 0
        while start < frames:
            parameter_start = parameter_index
            while (
                parameter_index < len(parameter_events)
                and parameter_events[parameter_index][0] == start
            ):
                parameter_index += 1
            end = start + self.block_size
            if parameter_index < len(parameter_events):
                end = min(end, parameter_events[parameter_index][0])
            end = min(end, frames)
            midi_start = midi_index
            while midi_index < len(midi_events) and midi_events[midi_index][0] < end:
                midi_index += 1
            segment_midi = midi_events[midi_start:midi_index]
            if len(segment_midi) > _MIDI_EVENT_CAPACITY:
                effect_id, count = Counter(event[1] for event in segment_midi).most_common(1)[0]
                if count > _MIDI_EVENT_CAPACITY:
                    raise ValidationError(
                        f"Effect {effect_id} has more than {_MIDI_EVENT_CAPACITY} MIDI events "
                        f"within {end - start} frames. Spread the events over more frames or "
                        "use a smaller block_size."
                    )
            segments.append(
                (start, end, parameter_events[parameter_start:parameter_index], segment_midi)
            )
            start = end
        return segments

    def _process_segment(
        self, output: np.ndarray, start: int, end: int, midi_events: list[Any]
    ) -> None:
        # Every MIDI-driven effect receives the render clock and its own (possibly
        # empty) event block before each native call.
        for node_id, native_index in self._midi_nodes:
            rows = []
            for frame, effect_id, (status, data1, data2) in midi_events:
                if effect_id != node_id:
                    continue
                note_on = status & 0xF0 == 0x90 and data2 > 0
                rows.append(
                    (
                        frame - start,
                        status | data1 << 8 | data2 << 16,
                        self._take_note_id() if note_on else 0,
                    )
                )
            self._native.set_midi_clock(native_index, self._midi_clock)
            self._native.set_midi_events(
                native_index,
                np.array(rows, dtype=np.uint32) if rows else _NO_MIDI_EVENTS,
                0,
            )
        segment = np.ascontiguousarray(output[:, start:end])
        self._native.process_in_place(segment)
        output[:, start:end] = segment
        self._midi_clock += end - start
        if self._telemetry_callbacks:
            self._drain_telemetry()

    def _take_note_id(self) -> int:
        note_id = self._next_note_id
        self._next_note_id = 1 if note_id == 0xFFFFFFFF else note_id + 1
        return note_id

    def _reset_midi(self) -> None:
        """Clear held notes and controller state and restart the MIDI clock."""
        for _, native_index in self._midi_nodes:
            self._native.set_midi_events(native_index, _NO_MIDI_EVENTS, _MIDI_RESET)
        self._midi_clock = 0
        self._next_note_id = 1

    def _drain_telemetry(self) -> None:
        packet = self._native.read_telemetry()
        dropped = int(self._native.last_telemetry_dropped())
        self._dropped_telemetry_frames += dropped
        frames, self._telemetry_pending_dropped = _decode_telemetry_packet(
            packet,
            self._telemetry_nodes,
            self._telemetry_pending_dropped + dropped,
        )
        for frame in frames:
            for callback in tuple(self._telemetry_callbacks):
                try:
                    callback(frame)
                except Exception as error:
                    _LOGGER.warning(
                        "EffeTune telemetry callback failed: %s",
                        error,
                        exc_info=True,
                    )

    def reset(self) -> None:
        if self._closed:
            raise StateError("cannot reset a closed stream")
        if self._native is None:
            return
        try:
            self._native.reset()
            for effect_id, (
                native_index,
                effect,
                initial_packed,
                initial_packed_bytes,
                layout_hash,
            ) in self._event_effects.items():
                self._native.set_effect_parameters(
                    native_index, initial_packed, layout_hash
                )
                if initial_packed_bytes is not None:
                    self._native.set_effect_parameter_bytes(
                        native_index, initial_packed_bytes, layout_hash
                    )
                self._current_parameters[effect_id] = dict(effect.parameters)
                self._processing_parameters[effect_id] = (
                    _canonicalize_processing_parameters(
                        effect.effect_type, effect.parameters
                    )
                )
            self._reset_midi()
        except Exception as error:
            raise EffeTuneRuntimeError("native DSP reset failed") from error

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._telemetry_callbacks.clear()
        if self._native is not None:
            try:
                self._native.close()
            finally:
                self._native = None

    def __enter__(self) -> "Stream":
        if self._closed:
            raise StateError("cannot enter a closed stream")
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()


__all__ = ["Chain", "Stream"]
