#pragma once
#include <CoreVideo/CoreVideo.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
// Borrowed buffers: the receiver must retain before returning. All credentials
// arrive on stdin, never argv, disk, diagnostics, or renderer events.
typedef void (*SFRTCFrame)(void *, uint64_t, CVPixelBufferRef, int, int);
typedef void (*SFRTCEvent)(void *, uint64_t, const char *, int);
int SFRTCStart(const char *json, uint64_t generation, void *context, SFRTCFrame frame, SFRTCEvent event);
void SFRTCStop(void);
int SFRTCCheck(void);
const char *SFRTCVersion(void);
int SFRTCTestFrame(uint64_t generation, void *context, SFRTCFrame frame, int kind, int format, int rotation);
#ifdef __cplusplus
}
#endif
