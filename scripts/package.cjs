const { packager } = require('@electron/packager');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
async function main() {
  execFileSync(process.execPath, [path.join(root, 'scripts/build-icon.cjs')], { stdio: 'inherit' });
  // Stage an explicit source allowlist; app-owned runtime service configuration is injected separately.
  const stage = path.join(root, 'build/app-stage');
  await fs.rm(stage, { recursive: true, force: true }); await fs.mkdir(stage, { recursive: true });
  await fs.cp(path.join(root, 'app'), path.join(stage, 'app'), { recursive: true });
  await fs.mkdir(path.join(stage, 'assets'));
  await fs.copyFile(path.join(root, 'assets/default-character.jpg'), path.join(stage, 'assets/default-character.jpg'));
  await fs.cp(path.join(root, 'assets/characters'), path.join(stage, 'assets/characters'), { recursive: true });
  await fs.mkdir(path.join(stage, 'assets/icons'));
  await fs.copyFile(path.join(root, 'assets/icons/soundface.png'), path.join(stage, 'assets/icons/soundface.png'));
  await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'soundface', version: '0.1.0', main: 'app/main.cjs', private: true }));
  // No provider credentials are packaged: the SoundFace server owns them.
  await fs.rm(path.join(root, 'build/cloud-runtime.json'), { force: true });
  const [folder] = await packager({ dir: stage, out: path.join(root, 'dist'), name: 'SoundFace', executableName: 'SoundFace', appBundleId: 'app.soundface.desktop', appVersion: '0.1.0', buildVersion: '1', platform: 'darwin', arch: process.arch, electronVersion: require('../package.json').devDependencies.electron, overwrite: true, asar: true, prune: false,
    icon: path.join(root, 'assets/icons/SoundFace.icns'),
    extendInfo: { LSMinimumSystemVersion: '13.0', NSMicrophoneUsageDescription: 'SoundFace 需要用麦克风，把你的声音送到直播软件。', NSCameraUsageDescription: 'SoundFace 需要用摄像头，按你的动作和表情生成数字人画面。', NSSystemExtensionUsageDescription: '提供 SoundFace Camera 虚拟摄像头。' },
    extraResource: [path.join(root, 'native/rtc/NOTICE.md'), path.join(root, 'docs/NATIVE_RTC.md'), path.join(root, 'build/soundface-audio'), path.join(root, 'build/soundface-video'), path.join(root, 'build/soundface-camera.node'), path.join(root, 'dist/SoundFace-Microphone-dev.pkg'), path.join(root, 'docs/DEVELOPMENT.md'), path.join(root, 'dist/BlackHole-LICENSE'), path.join(root, 'dist/BlackHole-source.tar.gz'), path.join(root, 'native/audio/SoundFaceConfig.h')]
  });
  const appPath = path.join(folder, 'SoundFace.app');
  await fs.cp(path.join(root, 'build/Frameworks'), path.join(appPath, 'Contents/Frameworks'), { recursive: true, verbatimSymlinks: true });
  const extensionPath = path.join(appPath, 'Contents/Library/SystemExtensions/app.soundface.camera.systemextension');
  await fs.mkdir(path.dirname(extensionPath), { recursive: true });
  await fs.cp(path.join(root, 'build/app.soundface.camera.systemextension'), extensionPath, { recursive: true });
  // Development signing only. Release builds require proper inside-out team signing and notarization.
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
  execFileSync('codesign', ['--force', '--sign', '-', '--entitlements', path.join(root, 'native/camera/Camera.entitlements'), extensionPath], { stdio: 'inherit' });
  // Restricted installation entitlements prevent an ad-hoc host from launching
  // under normal AMFI policy. The separate camera-test artifact adds them.
  execFileSync('codesign', ['--force', '--sign', '-', appPath], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
  const pkgRoot = path.join(root, 'build/desktop-pkg-root');
  await fs.rm(pkgRoot, { recursive: true, force: true });
  await fs.mkdir(path.join(pkgRoot, 'Applications'), { recursive: true });
  execFileSync('ditto', [appPath, path.join(pkgRoot, 'Applications/SoundFace.app')]);
  const plist = path.join(root, 'build/app-components.plist');
  execFileSync('pkgbuild', ['--analyze', '--root', pkgRoot, plist]);
  execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Set :0:BundleIsRelocatable false', plist]);
  execFileSync('pkgbuild', ['--root', pkgRoot, '--component-plist', plist, '--identifier', 'app.soundface.desktop.installer', '--version', '0.1.0', '--install-location', '/', path.join(root, 'dist/SoundFace-Desktop-dev.pkg')], { stdio: 'inherit' });
  console.log('Development app:', appPath);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
