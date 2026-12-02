const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { NativeRTC } = require('../app/native-rtc.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function setup() {
  const bridge = new EventEmitter(), calls = [], counts = [];
  bridge.command = async (action, args) => { calls.push({ action, args }); return action === 'list' ? { installed: true, inputs: [{ uid: 'physical', name: 'Camera' }] } : { ok: true }; };
  const video = { state: {}, start: async (uid, args) => { calls.push({ action: 'output-start', args }); video.state = { running: true, inputUID: uid }; }, stop: async () => { calls.push({ action: 'output-stop' }); video.state.running = false; } };
  const cloud = { state: { liveId: 'live' }, start: async () => { calls.push({ action: 'create' }); return { transport: { type: 'alirtc', token: 'ephemeral-test', renderUid: 'result' } }; }, stop: async reason => { calls.push({ action: 'hangup', reason }); }, heartbeat: value => counts.push(value) };
  const rtc = new NativeRTC({ bridge, video, cloud, permission: async () => true });
  return { rtc, bridge, cloud, video, calls, counts };
}
test('native preflight precedes create; credentials stay off the renderer and preview acknowledgements are session scoped', async () => {
  const f = setup(), previews = []; f.rtc.on('preview', value => previews.push(value));
  assert.deepEqual(await f.rtc.start('qinghe', { cameraLabel: 'Camera' }), { native: true });
  assert.deepEqual(f.calls.map(c => c.action), ['list', 'rtc-info', 'create', 'output-start', 'rtc-start']);
  f.bridge.emit('rtc-frames', { liveID: 'old', frames: 99 }); assert.equal(f.counts.length, 0);
  f.bridge.emit('rtc-frames', { liveID: 'live', frames: 1, width: 640, height: 360 });
  assert.equal(f.counts[0].frames, 1);
  f.bridge.emit('rtc-preview', { liveID: 'live', kind: 1, jpeg: 'test' }); assert.equal(previews.length, 1);
  assert.equal(f.rtc.acknowledge({ liveID: 'old', kind: 1 }), false);
  assert.equal(f.rtc.acknowledge({ liveID: 'live', kind: 1 }), true);
  assert.equal(f.rtc.acknowledge({ liveID: 'live', kind: 1 }), false);
  await f.rtc.stop();
  f.bridge.emit('rtc-frames', { liveID: 'live', frames: 2 }); assert.equal(f.counts.length, 1);
  f.bridge.emit('rtc-preview', { liveID: 'live', kind: 1 }); assert.equal(previews.length, 1);
});
test('no camera permission or unavailable selection creates no upstream session', async () => {
  for (const permission of [false, true]) {
    const f = setup(); f.rtc.permission = async () => permission;
    await assert.rejects(f.rtc.start('qinghe', { cameraLabel: 'Missing' }));
    assert.ok(!f.calls.some(c => c.action === 'create'));
  }
});
test('privacy/stop invalidates an in-flight permission without opening a session', async () => {
  const f = setup(), grant = deferred(); f.rtc.permission = () => grant.promise;
  const work = f.rtc.start('qinghe'); await f.rtc.stop(); grant.resolve(true);
  await assert.rejects(work, /已取消/); assert.ok(!f.calls.some(c => c.action === 'create'));
});
test('cancel during remote creation hangs up and never starts native capture', async () => {
  const f = setup(), created = deferred(); f.cloud.start = () => created.promise;
  const work = f.rtc.start('qinghe'); await tick(); await f.rtc.stop();
  created.resolve({ transport: { type: 'alirtc' } }); await assert.rejects(work, /已取消/);
  assert.ok(f.calls.some(c => c.action === 'hangup')); assert.ok(!f.calls.some(c => c.action === 'rtc-start'));
});
test('fatal SDK events stop output and hang up once without retry or fallback', async () => {
  const f = setup(); await f.rtc.start('qinghe');
  f.bridge.emit('rtc', { liveID: 'live', stage: 'rtc-error', code: 123 });
  f.bridge.emit('rtc', { liveID: 'live', stage: 'rtc-error', code: 123 }); await tick();
  assert.equal(f.calls.filter(c => c.action === 'hangup').length, 1);
  assert.equal(f.video.state.running, false); assert.equal(f.calls.filter(c => c.action === 'create').length, 1);
});
test('native SDK start failure stops output and hangs up the server session', async () => {
  const f = setup(), command = f.bridge.command;
  f.bridge.command = async (...args) => { if (args[0] === 'rtc-start') throw new Error('SDK rejected'); return command(...args); };
  await assert.rejects(f.rtc.start('qinghe'), /SDK rejected/);
  assert.equal(f.video.state.running, false); assert.ok(f.calls.some(c => c.action === 'hangup'));
});
test('stop during native output startup cancels the actual CaptureController queue', async () => {
  const { CaptureController } = require('../app/capture-controller.cjs');
  const f = setup(), output = deferred(), command = f.bridge.command;
  f.bridge.command = async (...args) => args[0] === 'start' ? output.promise : command(...args);
  f.rtc.video = new CaptureController(f.bridge, async () => true);
  const work = f.rtc.start('qinghe'); await tick();
  const stopping = f.rtc.stop(); await tick(); output.resolve({ ok: true });
  await assert.rejects(work, /已取消/); await stopping;
  assert.equal(f.rtc.video.state.running, false);
  assert.ok(!f.calls.some(c => c.action === 'rtc-start'));
});
test('stop while SDK start is in flight cannot resume capture when it resolves', async () => {
  const f = setup(), started = deferred(), command = f.bridge.command;
  f.bridge.command = async (...args) => args[0] === 'rtc-start' ? started.promise : command(...args);
  const work = f.rtc.start('qinghe'); await tick(); await f.rtc.stop();
  started.resolve({ ok: true }); await assert.rejects(work, /已取消/);
  assert.equal(f.rtc.video.state.running, false); assert.equal(f.rtc.liveID, null);
});
