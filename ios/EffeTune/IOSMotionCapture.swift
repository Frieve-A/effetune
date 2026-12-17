import CoreMotion
import Foundation

/// One capture owns its clock and queue so late updates cannot enter the next recording.
final class IOSMotionCapture {
    private let manager = CMMotionManager()
    private let queue = OperationQueue()
    private let lock = NSLock()
    private var firstTimestamp: TimeInterval?
    private var samples: [[Double]] = []
    private var failed = false

    init() throws {
        guard manager.isAccelerometerAvailable else { throw HostError.unavailable }
        queue.maxConcurrentOperationCount = 1
        // Core Motion clamps this request to the device's minimum interval.
        manager.accelerometerUpdateInterval = 0.001
        manager.startAccelerometerUpdates(to: queue) { [weak self] data, error in
            guard let self else { return }
            self.lock.withLock {
                guard !self.failed, error == nil, let data, self.samples.count < 2048 else {
                    self.failed = true
                    return
                }
                let start = self.firstTimestamp ?? data.timestamp
                self.firstTimestamp = start
                let a = data.acceleration
                let gravity = 9.80665
                self.samples.append([data.timestamp - start, a.x * gravity, a.y * gravity, a.z * gravity])
            }
        }
    }

    func read() throws -> [[Double]] {
        try lock.withLock {
            guard !failed else { throw HostError.unavailable }
            defer { samples = [] }
            return samples
        }
    }

    deinit { manager.stopAccelerometerUpdates() }
}
