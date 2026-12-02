const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { listPackage, extractFile } = require('@electron/asar');
const root = path.resolve(__dirname, '..');
const bundle = path.join(root, `dist/SoundFace-darwin-${process.arch}/SoundFace.app`);
const resources = path.join(bundle, 'Contents/Resources');
const archive = path.join(resources, 'app.asar');
const files = listPackage(archive);
assert.ok(files.includes('/app/main.cjs'));
assert.ok(files.includes('/assets/default-character.jpg'));
assert.deepEqual(extractFile(archive, 'assets/icons/soundface.png'), fs.readFileSync(path.join(root, 'assets/icons/soundface.png')), 'Packaged brand image is stale');
// Provider credentials must never ship in the app; the SoundFace server owns them.
assert.ok(!fs.existsSync(path.join(resources, 'cloud-runtime.json')), 'Provider credentials must not be bundled');
assert.ok(!extractFile(archive, 'app/index.html').toString().includes('key-dialog'), 'User-facing credential entry must not return');
assert.ok(!files.some(file => /(?:^|\/)\.env(?:\.|$)|(?:^|\/)\.git(?:\/|$)|\.log$/.test(file)));
for (const file of files.filter(file => /\.(?:cjs|js|json|html|css)$/.test(file))) {
  const packed = extractFile(archive, file.slice(1));
  const content = packed.toString();
  if (file.startsWith('/app/')) assert.deepEqual(packed, fs.readFileSync(path.join(root, file.slice(1))), `Packaged source is stale: ${file}`);
  assert.ok(!/vda_[a-zA-Z0-9_]{20,}/.test(content), `Credential-like value found in ${file}`);
}
for (const file of ['NATIVE_RTC.md', 'NOTICE.md', 'soundface-audio', 'soundface-video', 'soundface-camera.node', 'SoundFace-Microphone-dev.pkg', 'DEVELOPMENT.md', 'BlackHole-LICENSE', 'BlackHole-source.tar.gz', 'SoundFaceConfig.h']) assert.ok(fs.existsSync(path.join(resources, file)), file);
for (const file of ['soundface-audio', 'soundface-video', 'soundface-camera.node']) assert.deepEqual(fs.readFileSync(path.join(resources, file)), fs.readFileSync(path.join(root, 'build', file)), `Packaged native binary is stale: ${file}`);
assert.ok(fs.existsSync(path.join(bundle, 'Contents/Library/SystemExtensions/app.soundface.camera.systemextension/Contents/MacOS/SoundFaceCamera')));
for (const entry of fs.readdirSync(path.join(bundle, 'Contents/Frameworks'), { recursive: true, withFileTypes: true })) {
  if (entry.isSymbolicLink()) {
    const link = path.join(entry.parentPath, entry.name), target = fs.readlinkSync(link);
    assert.ok(!path.isAbsolute(target), 'Framework symlink must be relative');
    assert.ok(fs.realpathSync(link).startsWith(bundle + path.sep), 'Framework symlink must stay inside app');
  }
}
const sdkLines = execFileSync(path.join(resources, 'soundface-video'), ['--rtc-self-test'], {
  input: JSON.stringify({ id: 1, action: 'rtc-info' }) + '\n' + JSON.stringify({ id: 2, action: 'rtc-sdk-check' }) + '\n', encoding: 'utf8', timeout: 15000
}).trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
assert.ok(sdkLines.some(value => value.id === 1 && value.version === '7.8.10000-SNAPSHOT'));
assert.ok(sdkLines.some(value => value.id === 2 && value.result === 0), 'Packaged SDK initialization must succeed without joining/capture');
for (const framework of ['AliRTCSdk', 'UTDID', 'PluginAAC']) assert.ok(fs.existsSync(path.join(bundle, 'Contents/Frameworks', framework + '.framework', framework)));
execFileSync('codesign', ['--verify', '--deep', '--strict', bundle]);
const info = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path.join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }));
assert.equal(info.CFBundleIdentifier, 'app.soundface.desktop');
const bundleIcon = info.CFBundleIconFile.endsWith('.icns') ? info.CFBundleIconFile : info.CFBundleIconFile + '.icns';
assert.deepEqual(fs.readFileSync(path.join(resources, bundleIcon)), fs.readFileSync(path.join(root, 'assets/icons/SoundFace.icns')), 'Bundle icon is missing or stale');
assert.ok(info.NSMicrophoneUsageDescription); assert.ok(info.NSCameraUsageDescription);
const payload = execFileSync('pkgutil', ['--payload-files', path.join(root, 'dist/SoundFace-Microphone-dev.pkg')], { encoding: 'utf8' });
assert.ok(payload.includes('Library/Audio/Plug-Ins/HAL/SoundFace.driver/Contents/MacOS/SoundFace'));
assert.ok(!payload.includes('BlackHole.driver'));
console.log('PASS packaged source and app-owned service configuration match workspace; no user credential entry; native resources, signature, and source credential exclusion');
