import Foundation
import CoreVideo
import CoreImage
import ImageIO
import CoreMedia

private struct RTCFrame {
    let buffer: CVPixelBuffer
    let generation: UInt64
    let rotation: Int32
    let captured: CMTime
}
// Two bounded mailboxes (local/remote), and one acknowledgement-gated preview
// per kind. Preview encoding runs on a separate queue, never on the output path.
final class NativeRTC {
    let queue: DispatchQueue
    var onFrame: ((CIImage, CMTime, String) -> Void)?
    private let lock = NSLock()
    private var generation: UInt64 = 0
    private var liveID = ""
    private var slots: [RTCFrame?] = [nil, nil]
    private var scheduled = [false, false]
    private var received: UInt64 = 0
    private var dropped: UInt64 = 0
    private var previews = [false, false]
    private var previewAt: [Double] = [0, 0]
    private var firstAt: Double = 0, lastFrameAt: Double = 0, reportAt: Double = 0
    private var imageWidth = 0, imageHeight = 0
    private var watchdog: DispatchSourceTimer?
    private let previewQueue = DispatchQueue(label: "app.soundface.rtc.preview", qos: .utility)
    private let previewContext = CIContext(options: [.cacheIntermediates: false])
    init(queue: DispatchQueue) { self.queue = queue }
    func stop() {
        reportFinal()
        lock.lock(); generation &+= 1; liveID = ""; slots = [nil, nil]; previews = [false, false]; lock.unlock()
        watchdog?.cancel(); watchdog = nil
        SFRTCStop()
    }
    func reportFinal() {
        lock.lock(); let id = liveID, count = received, lost = dropped; lock.unlock()
        if !id.isEmpty { emit(["event": "rtc-frames", "liveID": id, "frames": count, "dropped": lost, "width": imageWidth, "height": imageHeight]) }
    }
    func start(_ config: [String: Any], simulate: Bool = false) throws {
        stop()
        guard let id = config["liveID"] as? String, !id.isEmpty else { throw VideoError.message("数字人会话无效") }
        lock.lock(); liveID = id; let token = generation; received = 0; dropped = 0; lock.unlock()
        firstAt = CMClockGetTime(CMClockGetHostTimeClock()).seconds; lastFrameAt = 0; reportAt = 0; imageWidth = 0; imageHeight = 0; previewAt = [0, 0]
        if !simulate {
            let data = try JSONSerialization.data(withJSONObject: config)
            let result = SFRTCStart(String(decoding: data, as: UTF8.self), token, Unmanaged.passUnretained(self).toOpaque(), Self.frameCallback, Self.eventCallback)
            guard result == 0 else { stop(); throw VideoError.message("原生数字人连接失败。（错误代码：RTC_\(result)）") }
            let timer = DispatchSource.makeTimerSource(queue: queue); watchdog = timer
            timer.schedule(deadline: .now() + 1, repeating: 1)
            timer.setEventHandler { [weak self] in
                guard let self else { return }
                let now = CMClockGetTime(CMClockGetHostTimeClock()).seconds
                if self.lastFrameAt == 0 ? now - self.firstAt > 25 : now - self.lastFrameAt > 10 {
                    self.stop(); emit(["event": "rtc", "liveID": id, "stage": "rtc-timeout", "code": 1])
                }
            }; timer.resume()
        }
    }
    func acknowledge(_ config: [String: Any]) {
        guard let id = config["liveID"] as? String, let kind = config["kind"] as? Int, (0...1).contains(kind) else { return }
        lock.lock(); if liveID == id { previews[kind] = false }; lock.unlock()
    }
    static let frameCallback: SFRTCFrame = { context, generation, buffer, rotation, kind in
        guard let context, let buffer, (0...1).contains(kind) else { return }
        Unmanaged<NativeRTC>.fromOpaque(context).takeUnretainedValue().offer(buffer, generation: generation, rotation: rotation, kind: Int(kind))
    }
    static let eventCallback: SFRTCEvent = { context, generation, stage, code in
        guard let context, let stage else { return }
        let rtc = Unmanaged<NativeRTC>.fromOpaque(context).takeUnretainedValue(), name = String(cString: stage)
        rtc.queue.async {
            rtc.lock.lock(); let valid = rtc.generation == generation && !rtc.liveID.isEmpty, id = rtc.liveID; rtc.lock.unlock()
            guard valid else { return }
            emit(["event": "rtc", "liveID": id, "stage": name, "code": code])
        }
    }
    private func offer(_ buffer: CVPixelBuffer, generation token: UInt64, rotation: Int32, kind: Int) {
        let frame = RTCFrame(buffer: buffer, generation: token, rotation: rotation, captured: CMClockGetTime(CMClockGetHostTimeClock()))
        lock.lock()
        guard token == generation, !liveID.isEmpty else { lock.unlock(); return }
        if kind == 1 { received &+= 1; if slots[kind] != nil { dropped &+= 1 } }
        slots[kind] = frame
        let schedule = !scheduled[kind]; scheduled[kind] = true; lock.unlock()
        if schedule { queue.async { self.drain(kind) } }
    }
    private func drain(_ kind: Int) {
        lock.lock(); let frame = slots[kind]; slots[kind] = nil; scheduled[kind] = false
        let valid = frame?.generation == generation && !liveID.isEmpty, id = liveID, count = received, lost = dropped; lock.unlock()
        guard valid, let frame else { return }
        let now = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        guard now - frame.captured.seconds <= 0.25 else { return }
        let orientation: Int32 = frame.rotation == 90 ? 6 : frame.rotation == 180 ? 3 : frame.rotation == 270 ? 8 : 1
        let image = CIImage(cvPixelBuffer: frame.buffer).oriented(forExifOrientation: orientation)
        if kind == 1 {
            lastFrameAt = now
            imageWidth = Int(image.extent.width); imageHeight = Int(image.extent.height)
            onFrame?(image, frame.captured, id)
            if now - reportAt >= 1 {
                emit(["event": "rtc-frames", "liveID": id, "frames": count, "dropped": lost, "width": Int(image.extent.width), "height": Int(image.extent.height)])
                reportAt = now
            }
        }
        lock.lock()
        let preview = !previews[kind] && now - previewAt[kind] >= (kind == 1 ? 0.05 : 0.2)
        if preview { previews[kind] = true; previewAt[kind] = now }; lock.unlock()
        if preview {
            previewQueue.async {
                let width: CGFloat = kind == 1 ? 640 : 320
                let scaled = image.transformed(by: CGAffineTransform(scaleX: min(1, width / image.extent.width), y: min(1, width / image.extent.width)))
                let jpeg = self.previewContext.jpegRepresentation(of: scaled, colorSpace: CGColorSpaceCreateDeviceRGB(), options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.65])
                self.lock.lock(); let stillValid = frame.generation == self.generation && self.liveID == id; self.lock.unlock()
                if stillValid, let jpeg, jpeg.count <= 524288 {
                    emit(["event": "rtc-preview", "liveID": id, "kind": kind, "capturedAt": Date().timeIntervalSince1970 * 1000 - max(0, CMClockGetTime(CMClockGetHostTimeClock()).seconds - frame.captured.seconds) * 1000, "jpeg": jpeg.base64EncodedString()])
                }
            }
        }
    }
    // No engine/camera/network. Called only in an explicitly launched self-test helper.
    func testFrame(_ config: [String: Any]) throws {
        lock.lock(); let token = generation; lock.unlock()
        let result = SFRTCTestFrame(token, Unmanaged.passUnretained(self).toOpaque(), Self.frameCallback, Int32(config["kind"] as? Int ?? 1), Int32(config["format"] as? Int ?? 0), Int32(config["rotation"] as? Int ?? 0))
        if result != 0 { throw VideoError.message("模拟原生帧失败") }
    }
}
