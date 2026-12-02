const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { AudioBridge } = require('../app/audio.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const binary = path.resolve(__dirname, '../build/soundface-video');
const nextEvent = (bridge, event) => once(bridge, event, { signal: AbortSignal.timeout(5000) }).then(([value]) => value);
function dimensions(base64) {
  const bytes = Buffer.from(base64, 'base64');
  for (let p = 2; p < bytes.length - 9;) {
    assert.equal(bytes[p], 255); const tag = bytes[p + 1], size = bytes.readUInt16BE(p + 2);
    if ([0xc0, 0xc1, 0xc2].includes(tag)) return [bytes.readUInt16BE(p + 7), bytes.readUInt16BE(p + 5)];
    p += size + 2;
  }
  throw new Error('JPEG dimensions missing');
}
test('real SDK loads and offline raw BGRA/I420 frames reach native conversion with orientation; preview is bounded', async () => {
  const bridge = new AudioBridge(binary, '原生 RTC', ['--rtc-self-test']);
  const previews = [], metrics = []; bridge.on('rtc-preview', v => previews.push(v)); bridge.on('rtc-frames', v => metrics.push(v));
  try {
    assert.match((await bridge.command('rtc-info')).version, /^7\.8\./);
    assert.equal((await bridge.command('rtc-sdk-check')).result, 0, 'real SDK configuration without joining or opening a camera');
    for (const [format, rotation, expected] of [[0, 0, [640, 360]], [1, 90, [360, 640]], [2, 180, [640, 360]], [3, 270, [360, 640]]]) {
      const liveID = `offline-${format}`;
      await bridge.command('start', { uid: 'vidu-probe', liveID });
      await bridge.command('rtc-test-start', { liveID });
      const first = nextEvent(bridge, 'rtc-preview');
      await bridge.command('rtc-test-frame', { format, rotation });
      const preview = await first; assert.equal(preview.liveID, liveID); assert.deepEqual(dimensions(preview.jpeg), expected);
      const before = previews.length;
      for (let i = 0; i < 12; i++) { await sleep(40); await bridge.command('rtc-test-frame', { format, rotation }); }
      assert.equal(previews.length, before, 'no acknowledgement means no further preview work');
      await bridge.command('rtc-preview-ack', { liveID: 'old', kind: 1 });
      await bridge.command('rtc-test-frame', { format, rotation }); await sleep(30); assert.equal(previews.length, before);
      await bridge.command('rtc-preview-ack', { liveID, kind: 1 });
      const resumed = nextEvent(bridge, 'rtc-preview'); await bridge.command('rtc-test-frame', { format, rotation }); await resumed;
      let output; bridge.on('frames', value => { output = value; });
      await bridge.command('stop'); assert.ok(output.converted >= 13); assert.equal(output.submitted, 0);
      await bridge.command('rtc-stop'); const afterStop = previews.length;
      await bridge.command('rtc-test-frame', { format, rotation }); await sleep(30); assert.equal(previews.length, afterStop);
    }
    assert.ok(metrics.some(v => v.frames >= 14));
  } finally { bridge.close(); }
});
test('normal helper rejects the offline injection commands', async () => {
  const bridge = new AudioBridge(binary);
  try { await assert.rejects(bridge.command('rtc-test-start', { liveID: 'not-allowed' }), /未知视频命令/); }
  finally { bridge.close(); }
});
