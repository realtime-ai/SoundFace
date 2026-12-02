# Vidu 原生 RTC 接入

2026-12-02：C++ 接入代码和本地验证已完成。**尚未用 Vidu 的真实会话凭证完成原生入会，也没有 Web/原生真实 CPU、内存和首帧耗时对照。** 不能把下面的模拟帧与设备结果当作真实数字人验收。

## 接入方式

- Vidu 创建会话和 WebSocket 控制仍由现有后端及 Electron 主进程处理。Vidu 使用阿里云 RTC 传输视频，这次替换的是 RTC Web SDK 媒体层。
- 原生默认模式使用官方 Mac C++ SDK。官方页面列为 7.8.0，下载包与实际 `GetSDKVersion()` 返回 **7.8.10000-SNAPSHOT**；没有将它标成稳定版。下载地址、SHA-256 和第三方说明在 `native/rtc/NOTICE.md`。官方包同时含 arm64 与 x86_64，本轮只在这台 arm64 Mac 编译运行。
- `app/native-rtc.cjs` 先申请摄像头权限、核对实体设备及辅助程序，再创建上游会话。主进程把短期 token、可选 channelId、userId 和指定 renderUid 通过 stdin 交给原生进程；不进入 argv、文件或渲染端。长期 API Key 仍只在服务端。
- `native/rtc/RTCBridge.mm` 使用真正的 `AliRTCSdk::AliEngine` C++ API：禁用音频发布和订阅、显式选择真实摄像头、720p30 采集/编码，只允许订阅指定生成用户。入会同时检查同步返回和异步结果；token 内置频道可省略 channelId，后端有 rtc.channel_id 时透传。
- SDK 回调收到 BGRA、I420、NV12 或 CVPixelBuffer 后，进入容量为一的最新帧槽。输出在同一原生进程完成旋转、缩放、AI 标识和 CMIO 入队，**不再经过浏览器 Canvas/JPEG 往返**。SDK 回调本身不执行销毁，也不等待界面。
- 预览另走独立队列：数字人最长边宽度上限 640、最多 20 fps，本机摄像头宽度上限 320、最多 5 fps。每种预览只允许一个未确认 JPEG；渲染端不确认时停止继续编码预览，原生输出继续。直播备用窗口和片段录制使用这路预览，因此其分辨率和帧率受上述上限约束；主虚拟摄像头仍为 1280×720。
- 在“高级 → 给客服看的信息 → 连接方式”可手动选择“Web 兼容模式”。选择仅对本次应用运行有效，重启恢复原生模式。失败时不会自动切换模式或重建付费会话。

## 停止与隐私

停止、初始化期间取消、隐私暂停、界面退出或 SDK 致命错误，都会使旧会话失效，关闭原生采集/发布并请求服务端挂断。服务端无法确认结束时沿用现有 `billing: unknown` 和手动重试逻辑。

辅助程序在首帧等待超过 25 秒、已有画面中断超过 10 秒时停止 RTC 并通知主进程挂断；输出帧仍沿用 250 ms 过期限制。界面晚到的解码、旧会话回调及旧预览确认不能重新显示或输出画面。辅助程序 stdin 关闭后释放 SDK 并退出。

## 构建与检查

```sh
npm run build:camera
npm test
npm --prefix workers test
node scripts/package.cjs
npm run verify:package
```

构建从官方地址下载并核对固定 SHA-256；服务商覆盖同名 SNAPSHOT 下载时校验会失败，需检查新版后再主动更新。Framework 不入源码库，打包到 `Contents/Frameworks` 并保留相对软链接。当前签名仅用于开发，未安装到 /Applications、未激活新系统组件、未发布或部署。

设备检查需本机已有 SoundFace Camera 和 ffmpeg，不安装组件、不打开真实摄像头、不联网或创建 RTC 会话：

```sh
node scripts/verify-native-output.cjs
# 可指定构建包中的辅助程序检查相同路径：
SOUNDFACE_VIDEO_BINARY="/path/to/SoundFace.app/Contents/Resources/soundface-video" node scripts/verify-native-output.cjs
```

结果保存在忽略入库的 `output/native-rtc/`。开发专用的 `--rtc-self-test` 提供真实 SDK 初始化检查和模拟原始帧输入；普通启动拒绝模拟输入命令。模拟帧检查不创建 RTC 引擎或加入房间，独立 SDK 配置检查会创建并销毁引擎，但不采集或入会。

## 本轮证据

- `npm test`：73 项 JS/原生桥接测试及摄像头、帧解码、音频 ring/重采样检查通过。新增测试覆盖四种帧格式和四个旋转方向、预览背压、停止后丢帧、权限期间取消、创建会话期间取消、输出启动与 SDK 启动期间取消、SDK 失败挂断、旧会话隔离和禁止自动重试。
- 后端 workerd/D1/DO 的 19 项测试通过，全部使用 fake 上游。
- 真正的 SDK `Create`、配置、observer 注册、指定用户订阅名单和 `Destroy` 返回成功；没有调用 JoinChannel。
- 已安装的 SoundFace Camera 实际接收本地 BGRA 模拟帧；ffmpeg 录取该虚拟设备。19 fps 源发送 57 帧，原生入队 55、丢弃 2，6 秒录制取得 180 帧、相邻不同画面共 56 次（含占位切换），停止后的末尾 10 帧一致。截图可见烧录的“AI 合成 · SoundFace”。该结果仅证明本地合成输出约能保留 19 fps，不证明云端吞吐或比 Web 模式更快。Web 路径在此前独立帧率修复中也已达到约 19 fps。
- Playwright 连接真实 Electron：通过实际 IPC 切换 Web/原生模式；使用原生辅助程序产生的 JPEG 注入 UI 验证大预览、小窗位置和停止清空。没有真实数字人，也没有打开真实摄像头。截图为 `output/playwright/native-simulated-preview.png`。页面既有的可选 compare-before.png 缺失提示仍使用原有剪影兜底。
- 开发 .app/.pkg 已构建，资源一致性、无凭证和 deep/strict 签名检查通过。另把包内 helper 与 Framework 复制到独立目录，检查全部软链接为相对路径，SDK 加载和配置仍成功，未依赖构建目录。

## 剩余验收

需另行批准有上限的真实 Vidu 短测，验证短期凭证兼容、媒体上传、仅结果用户订阅、原生首帧、停止后服务商结算及 Web/原生 CPU/内存/不同帧数对比。当前付费与部署授权不包含在本轮开发确认内，未执行这些操作。

官方依据：
- https://platform.vidu.cn/vidu-stream/doc/s2-editing/introduction
- https://help.aliyun.com/zh/ims/developer-reference/download-the-sdk
- https://help.aliyun.com/zh/live/mac-alirtcengine-class
