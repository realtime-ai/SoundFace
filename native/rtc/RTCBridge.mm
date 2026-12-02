#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>
#include <AliRTCSdk/engine_interface.h>
#include <AliRTCSdk/engine_media_engine.h>
#include <AliRTCSdk/engine_device_manager.h>
#include "RTCBridge.h"
#include <atomic>
#include <memory>
#include <mutex>
using namespace AliRTCSdk;

// SDK storage only lives until a callback returns. Copy raw planes into a bounded
// native pool; retain CVPixelBuffer input. Never JPEG-encode the output path.
class PixelCopy {
    CVPixelBufferPoolRef pool = nullptr;
    int width = 0, height = 0; OSType pixelFormat = 0;
    std::mutex mutex;
public:
    ~PixelCopy() { if (pool) CFRelease(pool); }
    CVPixelBufferRef copy(const AliEngineVideoRawData &raw) {
        if (raw.width < 1 || raw.height < 1 || raw.width > 4096 || raw.height > 2160) return nullptr;
        if (raw.type == AliEngineBufferTypeCVPixelBuffer && raw.pixelBuffer) {
            auto buffer = static_cast<CVPixelBufferRef>(raw.pixelBuffer);
            if (CVPixelBufferGetWidth(buffer) > 4096 || CVPixelBufferGetHeight(buffer) > 2160) return nullptr;
            return CVPixelBufferRetain(buffer);
        }
        if (raw.type != AliEngineBufferTypeRawData) return nullptr;
        bool bgra = raw.format == AliEngineVideoFormatBGRA;
        bool i420 = raw.format == AliEngineVideoFormatI420;
        bool nv12 = raw.format == AliEngineVideoFormatNV12;
        if (!bgra && !i420 && !nv12) return nullptr;
        if (bgra && (!raw.dataPtr || raw.stride < raw.width * 4)) return nullptr;
        if (!bgra && (!raw.dataYPtr || !raw.dataUPtr || raw.width % 2 || raw.height % 2 || raw.strideY < raw.width || raw.strideU < (i420 ? raw.width / 2 : raw.width))) return nullptr;
        if (i420 && (!raw.dataVPtr || raw.strideV < raw.width / 2)) return nullptr;
        std::lock_guard<std::mutex> lock(mutex);
        OSType format = bgra ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
        if (!pool || raw.width != width || raw.height != height || format != pixelFormat) {
            if (pool) CFRelease(pool); pool = nullptr;
            width = raw.width; height = raw.height; pixelFormat = format;
            NSDictionary *attrs = @{(id)kCVPixelBufferWidthKey:@(width), (id)kCVPixelBufferHeightKey:@(height), (id)kCVPixelBufferPixelFormatTypeKey:@(format), (id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
            if (CVPixelBufferPoolCreate(nullptr, nullptr, (__bridge CFDictionaryRef)attrs, &pool) != kCVReturnSuccess) return nullptr;
        }
        CVPixelBufferRef target = nullptr;
        NSDictionary *limits = @{(id)kCVPixelBufferPoolAllocationThresholdKey:@4};
        if (CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(nullptr, pool, (__bridge CFDictionaryRef)limits, &target) != kCVReturnSuccess) return nullptr;
        CVPixelBufferLockBaseAddress(target, 0);
        if (bgra) {
            auto out = static_cast<uint8_t *>(CVPixelBufferGetBaseAddress(target));
            for (int y=0; y<height; ++y) memcpy(out + y*CVPixelBufferGetBytesPerRow(target), static_cast<const uint8_t *>(raw.dataPtr)+y*raw.stride, width*4);
        } else {
            auto luma = static_cast<uint8_t *>(CVPixelBufferGetBaseAddressOfPlane(target, 0));
            auto chroma = static_cast<uint8_t *>(CVPixelBufferGetBaseAddressOfPlane(target, 1));
            for (int y=0; y<height; ++y) memcpy(luma + y*CVPixelBufferGetBytesPerRowOfPlane(target, 0), static_cast<const uint8_t *>(raw.dataYPtr)+y*raw.strideY, width);
            for (int y=0; y<height/2; ++y) {
                auto out = chroma + y*CVPixelBufferGetBytesPerRowOfPlane(target, 1);
                const auto u = static_cast<const uint8_t *>(raw.dataUPtr)+y*raw.strideU;
                if (nv12) memcpy(out, u, width);
                else { const auto v = static_cast<const uint8_t *>(raw.dataVPtr)+y*raw.strideV; for (int x=0; x<width/2; ++x) { out[x*2]=u[x]; out[x*2+1]=v[x]; } }
            }
            CVBufferSetAttachment(target, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
        }
        CVPixelBufferUnlockBaseAddress(target, 0); return target;
    }
};
class RTC final : public AliEngineEventListener, public IVideoFrameObserver {
public:
    AliEngine *engine = nullptr; IAliEngineMediaEngine *media = nullptr;
    std::atomic<bool> active{false}; uint64_t generation; void *context; SFRTCFrame frame; SFRTCEvent event;
    std::string renderUID; PixelCopy remoteCopy, localCopy;
    RTC(uint64_t g, void *c, SFRTCFrame f, SFRTCEvent e, const char *uid): generation(g), context(c), frame(f), event(e), renderUID(uid) {}
    void signal(const char *stage, int code) { if (active) event(context, generation, stage, code); }
    void OnJoinChannelResult(int result, const char *, const char *, int) override { signal("rtc-joined", result); }
    void OnJoinChannelResult(int result, const char *, int) override { signal("rtc-joined", result); }
    void OnRemoteUserOnLineNotify(const char *uid, int) override { if (uid && renderUID == uid) signal("render-online", 0); }
    void OnRemoteUserOffLineNotify(const char *uid, AliEngineUserOfflineReason reason) override { if (uid && renderUID == uid) signal("render-offline", reason); }
    void OnConnectionStatusChange(int status, int) override { signal("rtc-connection", status); }
    void OnOccurError(int error, const char *) override { signal("rtc-error", error); }
    void OnBye(int code) override { signal("rtc-bye", code); }
    void OnAuthInfoExpired() override { signal("rtc-expired", 1); }
    AliEngineVideoFormat GetVideoFormatPreference() override { return AliEngineVideoFormatBGRA; }
    bool OnCaptureVideoSample(AliEngineVideoSource source, AliEngineVideoRawData &raw) override { return receive(source, raw, 0); }
    bool OnPreEncodeVideoSample(AliEngineVideoSource, AliEngineVideoRawData &) override { return false; }
    bool OnRemoteVideoSample(const char *uid, AliEngineVideoSource source, AliEngineVideoRawData &raw) override {
        if (uid && renderUID == uid) receive(source, raw, 1); return false;
    }
    bool receive(AliEngineVideoSource source, AliEngineVideoRawData &raw, int kind) {
        if (!active || source != AliEngineVideoSourceCamera) return false;
        @autoreleasepool {
            auto buffer = (kind ? remoteCopy : localCopy).copy(raw);
            if (buffer) { if (active) frame(context, generation, buffer, raw.rotation, kind); CVPixelBufferRelease(buffer); }
        }
        return false;
    }
    ~RTC() {
        active = false;
        if (engine) {
            engine->PublishLocalVideoStream(false); engine->EnableLocalVideo(false); engine->StopPreview();
            if (media) { media->UnRegisterVideoSampleObserver(this); media->Release(); }
            engine->SetEngineEventListener(nullptr); engine->LeaveChannel();
            // The SDK contract says Destroy is synchronous; never run on callbacks.
            AliEngine::Destroy();
        }
    }
};
static std::unique_ptr<RTC> rtc;
extern "C" const char *SFRTCVersion() { return AliEngine::GetSDKVersion(); }
extern "C" void SFRTCStop() { rtc.reset(); }
static int configure(RTC *next) {
        AliEngine::SetLogLevel(AliEngineLogLevelNone); AliEngine::EnableUploadLog(false);
        next->engine = AliEngine::Create(""); if (!next->engine) return -5;
        auto engine = next->engine; engine->EnableStatsReport(false);
        if (engine->EnableLocalVideo(false) != 0) return -15;
        auto check = [](int result) { return result == 0; };
        if (!check(engine->PublishLocalAudioStream(false)) || !check(engine->SubscribeAllRemoteAudioStreams(false)) || !check(engine->SetDefaultSubscribeAllRemoteVideoStreams(true)) || !check(engine->SetChannelProfile(AliEngineCommunication))) return -6;
        AliEngineVideoEncoderConfiguration encoding{}; encoding.dimensions.width = 1280; encoding.dimensions.height = 720; encoding.frameRate = AliEngineFrameRateFps30;
        if (!check(engine->SetVideoEncoderConfiguration(encoding))) return -9;
        AliEngineCameraCapturerConfiguration capture{}; capture.preference = AliEngineCaptureOutputPreferencePerformance; capture.fps = 30;
        if (!check(engine->SetCameraCapturerConfiguration(capture))) return -10;
        if (engine->QueryInterface(AliEngineInterfaceMediaEngine, reinterpret_cast<void **>(&next->media)) != 0 || !next->media) return -11;
        next->media->RegisterVideoSampleObserver(next);
        if (!check(engine->SetEngineEventListener(next))) return -12;
        // Subscribe only the generated user; never another participant's video/audio.
        const char *allowed[] = { next->renderUID.c_str() };
        if (!check(engine->SetSubscribeRemoteVideoStreamAllowList(allowed, 1))) return -13;
        return 0;
}
extern "C" int SFRTCCheck() {
    if (rtc) return -1;
    auto next = std::make_unique<RTC>(0, nullptr, nullptr, nullptr, "offline-result");
    return configure(next.get());
}
extern "C" int SFRTCStart(const char *json, uint64_t generation, void *context, SFRTCFrame frame, SFRTCEvent event) {
    @autoreleasepool {
        if (rtc || !json || !frame || !event) return -1;
        NSDictionary *config = [NSJSONSerialization JSONObjectWithData:[[NSString stringWithUTF8String:json] dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
        if (![config isKindOfClass:NSDictionary.class]) return -2;
        NSString *token = config[@"token"], *uid = config[@"userId"], *remote = config[@"renderUid"], *channel = config[@"channelId"], *camera = config[@"cameraUID"];
        for (id value in @[token ?: @"", remote ?: @"", camera ?: @""]) if (![value isKindOfClass:NSString.class] || [value length] == 0) return -2;
        if (uid && ![uid isKindOfClass:NSString.class]) return -2;
        if (channel && ![channel isKindOfClass:NSString.class]) return -2;
        if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo] != AVAuthorizationStatusAuthorized) return -3;
        BOOL found = NO;
        for (AVCaptureDevice *device in [AVCaptureDevice devicesWithMediaType:AVMediaTypeVideo]) {
            if ([device.uniqueID isEqualToString:camera] && ![device.localizedName isEqualToString:@"SoundFace Camera"]) found = YES;
        }
        if (!found) return -4;
        auto next = std::make_unique<RTC>(generation, context, frame, event, remote.UTF8String);
        int setup = configure(next.get()); if (setup != 0) return setup;
        auto engine = next->engine;
        auto check = [](int result) { return result == 0; };
        IAliEngineVideoDeviceManager *devices = nullptr;
        if (engine->QueryInterface(AliEngineInterfaceVideoDeviceManger, reinterpret_cast<void **>(&devices)) != 0 || !devices) return -7;
        int selected = devices->SetCurrentCameraID(camera.UTF8String); devices->Release(); if (selected != 0) return -8;
        if ([config[@"tcp"] boolValue]) engine->SetParameter("{\"net\":{\"useTCP\":true}}");
        next->active = true;
        if (!check(engine->EnableLocalVideo(true)) || !check(engine->PublishLocalVideoStream(true))) return -14;
        int result = engine->JoinChannel(token.UTF8String, channel.length ? channel.UTF8String : nullptr, uid.length ? uid.UTF8String : nullptr, "SoundFace");
        if (result != 0) return result;
        rtc = std::move(next); return 0;
    }
}
// Offline hook exercises the same SDK-frame adapter, including padded strides
// and planar YUV, without creating an RTC engine, opening a camera or networking.
extern "C" int SFRTCTestFrame(uint64_t generation, void *context, SFRTCFrame frame, int kind, int format, int rotation) {
    static PixelCopy pixels; static uint8_t sequence = 0; ++sequence;
    AliEngineVideoRawData raw; raw.width = 640; raw.height = 360; raw.rotation = rotation;
    raw.format = format == 1 ? AliEngineVideoFormatI420 : format == 2 ? AliEngineVideoFormatNV12 : AliEngineVideoFormatBGRA;
    std::vector<uint8_t> bytes(672*4*360, 0);
    raw.stride = 672*4; raw.strideY = 672; raw.strideU = 336; raw.strideV = 336;
    if (format == 1 || format == 2) {
        if (format == 2) raw.strideU = 672;
        std::fill(bytes.begin(), bytes.end(), 128); raw.dataYPtr=bytes.data(); raw.dataUPtr=bytes.data()+672*360; raw.dataVPtr=bytes.data()+672*360+336*180;
    } else { for (int y=0;y<360;++y) for (int x=0;x<640;++x) { auto p=bytes.data()+y*raw.stride+x*4; p[0]=uint8_t(x+sequence); p[1]=uint8_t(y); p[2]=100; p[3]=255; } raw.dataPtr=bytes.data(); }
    auto buffer = pixels.copy(raw); if (!buffer) return -1;
    if (format == 3) {
        AliEngineVideoRawData native = raw; native.type = AliEngineBufferTypeCVPixelBuffer; native.pixelBuffer = buffer;
        auto retained = pixels.copy(native); CVPixelBufferRelease(buffer); buffer = retained;
        if (!buffer) return -1;
    }
    frame(context, generation, buffer, rotation, kind); CVPixelBufferRelease(buffer); return 0;
}
