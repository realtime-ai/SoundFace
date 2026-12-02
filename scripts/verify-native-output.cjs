'use strict';
// Manual, local-only device check. Sends synthetic raw frames to the installed
// SoundFace Camera and records that virtual device. Never opens a real camera,
// joins RTC, creates a provider session, or changes extension installation.
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { AudioBridge } = require('../app/audio.cjs');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const root = path.resolve(__dirname, '..'), output = path.join(root, 'output/native-rtc'); fs.mkdirSync(output, { recursive: true });
  const binary = process.env.SOUNDFACE_VIDEO_BINARY || path.join(root, 'build/soundface-video');
  const bridge = new AudioBridge(binary, '原生 RTC', ['--rtc-self-test']);
  let capture;
  try {
    if (!(await bridge.command('list')).installed) throw new Error('SoundFace Camera is not installed; this check does not install it.');
    const file = path.join(output, 'synthetic-native.mkv');
    let logs = '';
    capture = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'warning', '-y', '-f', 'avfoundation', '-framerate', '30', '-i', 'SoundFace Camera:none', '-t', '6', '-nostats', '-stats_period', '0.1', '-progress', 'pipe:1', '-an', '-c:v', 'ffv1', file]);
    capture.stderr.on('data', bytes => { logs += bytes; });
    const completed = once(capture, 'exit');
    await Promise.race([
      new Promise(resolve => { let progress = ''; capture.stdout.on('data', bytes => { progress += bytes; if (/frame=\s*[1-9]\d*/.test(progress)) resolve(); }); }),
      wait(8000).then(() => { throw new Error('Virtual camera did not produce its initial slate: ' + logs.slice(-1000)); })
    ]);
    const liveID = 'offline-device-test';
    await bridge.command('start', { uid: 'vidu', liveID });
    await bridge.command('rtc-test-start', { liveID });
    let counts; bridge.on('frames', value => { counts = value; });
    const fps = 19, frames = 57, started = performance.now();
    for (let i = 0; i < frames; i++) {
      await wait(Math.max(0, started + i * 1000 / fps - performance.now()));
      await bridge.command('rtc-test-frame');
    }
    await wait(80); await bridge.command('rtc-stop'); await bridge.command('stop');
    const [status] = await Promise.race([completed, wait(12000).then(() => { throw new Error('ffmpeg capture timed out'); })]);
    if (status !== 0) throw new Error('Virtual-camera capture failed: ' + logs.slice(-1200));
    const hashes = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 'framemd5', '-'], { encoding: 'utf8' }).split('\n').filter(line => line && !line.startsWith('#')).map(line => line.split(',').at(-1).trim());
    const different = hashes.filter((hash, i) => !i || hashes[i - 1] !== hash).length;
    const report = { source: 'synthetic BGRA raw callback; no RTC/network/camera capture', sourceFPS: fps, sent: frames, native: counts, capturedFrames: hashes.length, consecutiveDifferentFrames: different, postStopSlateStable: hashes.slice(-10).every(hash => hash === hashes.at(-1)), recording: 'synthetic-native.mkv' };
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '1.5', '-i', file, '-frames:v', '1', path.join(output, 'native-output.png')]);
    console.log(JSON.stringify(report, null, 2));
    if ((counts?.submitted || 0) < 54 || different < 52 || !report.postStopSlateStable) throw new Error('Native output cadence or post-stop slate did not meet the local check');
  } finally { capture?.kill(); bridge.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
