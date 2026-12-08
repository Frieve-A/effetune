import AVFAudio
import AVKit
import UIKit

@MainActor
final class AudioSession {
    private let session = AVAudioSession.sharedInstance()
    private var observers: [NSObjectProtocol] = []
    private var interruption = 0
    private var resumable = false
    private var active = false
    private let bufferKey = "EffeTune.PreferredIOBufferMs"
    private var originalBuffer: TimeInterval?
    private var requestedChannels = 2
    private let emit: (String, [String: Any]) -> Void

    init(emit: @escaping (String, [String: Any]) -> Void) {
        self.emit = emit
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] note in
            let began = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue
            let options = AVAudioSession.InterruptionOptions(rawValue: note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            Task { @MainActor in
                guard let self else { return }
                if began { self.interruption += 1; self.active = false }
                self.resumable = !began && options.contains(.shouldResume)
                self.emit("audio.interruption", ["began": began, "shouldResume": self.resumable, "id": self.interruption])
            }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.emit("audio.routeChanged", self.routes())
            }
        })
    }

    deinit { for observer in observers { NotificationCenter.default.removeObserver(observer) } }

    func resumeAfterInterruption(_ id: Int?) throws -> Bool {
        guard resumable, id == interruption else { return false }
        try session.setActive(true)
        active = true
        resumable = false
        return true
    }

    func routes() -> [String: Any] {
        func port(_ value: AVAudioSessionPortDescription) -> [String: String] {
            ["id": value.uid, "label": value.portName]
        }
        return ["preferredBufferMs": UserDefaults.standard.integer(forKey: bufferKey), "inputCapable": session.category == .playAndRecord,
                "sampleRate": session.sampleRate, "bufferDuration": session.ioBufferDuration,
                "inputChannels": session.inputNumberOfChannels, "outputChannels": session.outputNumberOfChannels,
                "maximumOutputChannels": session.maximumOutputNumberOfChannels,
                "selectedInput": session.preferredInput?.uid ?? "default",
                "inputs": (session.availableInputs ?? []).map(port), "outputs": session.currentRoute.outputs.map(port)]
    }

    func diagnostics() -> [String: Any] {
        let device = UIDevice.current
        let route = session.currentRoute
        func port(_ value: AVAudioSessionPortDescription) -> [String: String] {
            ["label": value.portName, "type": value.portType.rawValue]
        }
        var result: [String: Any] = [
            "systemName": device.systemName, "systemVersion": device.systemVersion, "model": device.model,
            "category": session.category.rawValue, "mode": session.mode.rawValue,
            "preferredBufferMs": UserDefaults.standard.integer(forKey: bufferKey),
            "inputChannels": session.inputNumberOfChannels, "outputChannels": session.outputNumberOfChannels,
            "inputs": route.inputs.map(port), "outputs": route.outputs.map(port)
        ]
        result["appVersion"] = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        if session.sampleRate > 0 { result["sampleRate"] = session.sampleRate }
        if session.ioBufferDuration > 0 { result["bufferDuration"] = session.ioBufferDuration }
        if !route.inputs.isEmpty { result["inputLatency"] = session.inputLatency }
        if !route.outputs.isEmpty { result["outputLatency"] = session.outputLatency }
        return result
    }

    func listInputs() throws -> [String: Any] {
        if session.category == .playAndRecord && active { return routes() }
        let category = session.category, mode = session.mode, options = session.categoryOptions
        let wasActive = active
        let ports: [String: Any]
        try setCaptureCategory()
        do {
            // Listing ports does not open a recording stream or change the chosen input.
            try session.setActive(true)
            ports = routes()
        } catch {
            try session.setCategory(category, mode: mode, options: options)
            throw error
        }
        try session.setCategory(category, mode: mode, options: options)
        if !wasActive { try session.setActive(false, options: .notifyOthersOnDeactivation) }
        return ports
    }

    private func setCaptureCategory() throws {
        try session.setCategory(.playAndRecord, mode: .measurement,
                                options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, .allowAirPlay])
    }

    func setBuffer(_ ms: Int?) throws -> [String: Any] {
        guard let ms, ms == 0 || (1...100).contains(ms) else { throw HostError.invalid }
        rememberDefaultBuffer()
        if ms == 0 {
            if let originalBuffer { try session.setPreferredIOBufferDuration(originalBuffer) }
        } else { try session.setPreferredIOBufferDuration(Double(ms) / 1000) }
        UserDefaults.standard.set(ms, forKey: bufferKey)
        return routes()
    }

    private func rememberDefaultBuffer() {
        guard originalBuffer == nil else { return }
        let duration = session.preferredIOBufferDuration > 0 ? session.preferredIOBufferDuration : session.ioBufferDuration
        if duration > 0 { originalBuffer = duration }
    }

    private func restoreBuffer() {
        rememberDefaultBuffer()
        let ms = UserDefaults.standard.integer(forKey: bufferKey)
        if ms > 0 {
            do { try session.setPreferredIOBufferDuration(Double(ms) / 1000) }
            catch { NSLog("EffeTune buffer preference was unavailable: %@", String(describing: error)) }
        }
    }

    func prepareOutput(_ payload: [String: Any]) throws -> [String: Any] {
        guard let channels = payload["channels"] as? Int, (1...16).contains(channels) else { throw HostError.invalid }
        requestedChannels = channels
        if session.category != .playAndRecord { try session.setCategory(.playback, mode: .default) }
        if let rate = payload["sampleRate"] as? Double, (8000...384000).contains(rate) {
            do { try session.setPreferredSampleRate(rate) }
            catch { NSLog("EffeTune sample-rate preference was unavailable: %@", String(describing: error)) }
        }
        try session.setActive(true)
        active = true
        restoreBuffer()
        applyChannels()
        return routes()
    }

    private func applyChannels() {
        let outputs = min(requestedChannels, session.maximumOutputNumberOfChannels)
        let inputs = min(requestedChannels, session.maximumInputNumberOfChannels)
        do {
            if outputs > 0, session.outputNumberOfChannels != outputs { try session.setPreferredOutputNumberOfChannels(outputs) }
            if session.category == .playAndRecord, inputs > 0, session.inputNumberOfChannels != inputs {
                try session.setPreferredInputNumberOfChannels(inputs)
            }
        } catch { NSLog("EffeTune channel preference was unavailable: %@", String(describing: error)) }
    }

    func configure(_ payload: [String: Any]) throws -> [String: Any] {
        guard let input = payload["input"] as? Bool else { throw HostError.invalid }
        if input {
            try setCaptureCategory()
        } else {
            try session.setCategory(.playback, mode: .default)
        }
        if let rate = payload["sampleRate"] as? Double, (8000...384000).contains(rate) { try session.setPreferredSampleRate(rate) }
        try session.setActive(true)
        active = true
        restoreBuffer()
        applyChannels()
        return routes()
    }

    func selectInput(_ id: String?) throws -> [String: Any] {
        guard let id else { throw HostError.invalid }
        if id == "default" { try session.setPreferredInput(nil) }
        else {
            guard let port = session.availableInputs?.first(where: { $0.uid == id }) else { throw HostError.unavailable }
            try session.setPreferredInput(port)
        }
        applyChannels()
        return routes()
    }
}

// AVRoutePickerView is Apple's public control for user-selected external playback routes.
final class RoutePickerController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        title = NSLocalizedString("Audio Output", comment: "")
        view.backgroundColor = .systemBackground
        navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(closePicker))
        let picker = AVRoutePickerView()
        picker.accessibilityLabel = NSLocalizedString("Choose an audio output", comment: "")
        let label = UILabel()
        label.text = picker.accessibilityLabel
        label.textColor = .label
        label.adjustsFontForContentSizeCategory = true
        label.font = .preferredFont(forTextStyle: .body)
        let stack = UIStackView(arrangedSubviews: [picker, label])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
                                     stack.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
                                     picker.widthAnchor.constraint(equalToConstant: 64), picker.heightAnchor.constraint(equalToConstant: 64)])
    }
    @objc private func closePicker() { dismiss(animated: true) }
}
