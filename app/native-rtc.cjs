'use strict';
const { EventEmitter } = require('node:events');
// Owns the native media half of one server-owned session. No automatic retry or
// Web fallback: either could open another paid session without user intent.
class NativeRTC extends EventEmitter {
  constructor({ bridge, video, cloud, permission, privacy = () => false, tcp = false }) {
    super(); Object.assign(this, { bridge, video, cloud, permission, privacy, tcp });
    this.generation = 0; this.liveID = null; this.starting = null; this.stopping = null;
    this.metrics = { frames: 0, width: 0, height: 0 }; this.previewPending = new Set();
    bridge.on('rtc', event => this.event(event));
    bridge.on('rtc-frames', event => {
      if (event.liveID !== this.liveID || !Number.isSafeInteger(event.frames) || event.frames <= this.metrics.frames) return;
      this.metrics = { frames: event.frames, width: event.width, height: event.height };
      cloud.heartbeat(this.metrics);
    });
    bridge.on('rtc-preview', event => {
      if (event.liveID !== this.liveID || this.privacy() || ![0, 1].includes(event.kind)) return;
      // The helper waits for the renderer's acknowledgement before another JPEG.
      // Native output does not depend on acknowledgements or preview decoding.
      this.previewPending.add(event.kind); this.emit('preview', event);
    });
    bridge.on('stopped', () => { if (this.liveID) void this.fail('原生视频进程已停止，数字人已关闭。'); });
  }
  event(event) {
    if (event.liveID !== this.liveID) return;
    this.emit('diagnostic', { stage: event.stage, code: event.code === 0 && ['rtc-joined', 'render-online'].includes(event.stage) ? 'ok' : event.code });
    if (['rtc-error', 'rtc-bye', 'rtc-expired', 'rtc-timeout'].includes(event.stage) || (event.stage === 'rtc-joined' && event.code !== 0)) {
      void this.fail(`原生数字人连接中断，已关闭。（错误代码：${event.stage}_${event.code}）`);
    }
  }
  async fail(message) {
    if (this.failing) return;
    this.failing = true;
    try { await Promise.allSettled([this.stop(), this.cloud.stop(message)]); }
    finally { this.failing = false; }
  }
  start(characterId, { cameraLabel = '', output = true } = {}) {
    if (this.starting || this.stopping || this.liveID) return Promise.reject(new Error('请先关闭当前数字人。'));
    const token = ++this.generation;
    const check = () => { if (token !== this.generation || this.privacy()) throw new Error('已取消'); };
    this.starting = (async () => {
      try {
        if (!await this.permission()) throw new Error('请先允许 SoundFace 使用摄像头。');
        check();
        const cameras = await this.bridge.command('list'); check();
        const camera = cameraLabel ? cameras.inputs.find(item => item.name === cameraLabel) : cameras.inputs[0];
        if (!camera) throw new Error('所选摄像头不可用，请重新选择。');
        if (output && !cameras.installed) throw new Error('还没安装虚拟摄像头。');
        // Check SDK loading before creating a billable provider session.
        await this.bridge.command('rtc-info'); check();
        const { transport } = await this.cloud.start(characterId); check();
        if (transport.type !== 'alirtc') throw new Error('当前服务暂不支持原生连接，请在高级设置中选择 Web 兼容模式。');
        this.liveID = this.cloud.state.liveId;
        this.metrics = { frames: 0, width: 0, height: 0 }; this.previewPending.clear();
        if (output) { await this.video.start('vidu', { liveID: this.liveID }); check(); }
        await this.bridge.command('rtc-start', { ...transport, liveID: this.liveID, cameraUID: camera.uid, tcp: this.tcp }); check();
        return { native: true };
      } catch (error) {
        // Close native capture and confirm server hangup even if cancellation
        // landed while create, output start, or SDK start was in flight.
        await Promise.allSettled([this.stop(), this.cloud.stop()]); throw error;
      }
    })().finally(() => { this.starting = null; });
    return this.starting;
  }
  stop() {
    ++this.generation;
    const hadSession = Boolean(this.liveID); this.liveID = null; this.previewPending.clear();
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      await this.bridge.command('rtc-stop').catch(() => {});
      if (hadSession) await this.video.stop().catch(() => {});
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }
  acknowledge({ liveID, kind } = {}) {
    if (liveID !== this.liveID || !this.previewPending.delete(kind)) return false;
    void this.bridge.command('rtc-preview-ack', { liveID, kind }).catch(() => {}); return true;
  }
}
module.exports = { NativeRTC };
