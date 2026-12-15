# 从源码构建

所有代码都在 [GitHub 仓库](https://github.com/catundercar/dudu-app)中。仓库的 README 是维护者的参考文档；本页汇总了构建步骤。

## 依赖

- **Node.js 22** 和 npm
- **Rust**（stable 工具链）
- **Python 3.9 及以上** 并装有 `pmlib`，或使用 `npm run build:mac` 准备的内置运行时
- **Herdr Core（`hc`）**：由构建脚本下载并打包，无需预先安装
- 可选：
  - iPhone 和 iPad：**Xcode**，以及 Rust 目标 `aarch64-apple-ios-sim`（真机还需要 `aarch64-apple-ios`）
  - Android：**Android SDK + NDK 27 + JDK 21**，以及 Rust 目标 `aarch64-linux-android`

## 获取代码并测试

```sh
git clone https://github.com/catundercar/dudu-app.git
cd dudu-app
npm ci

npm run typecheck
npm test
cargo test --manifest-path src-tauri/Cargo.toml
```

## 桌面端

```sh
# macOS：dudu.app 和 .dmg，内置 Python、pmlib 和 Herdr Core
npm run build:mac

# Windows：NSIS 安装包（通过 cargo-xwin 交叉编译）
npm run build:win
```

`build:mac` 和 `build:win` 会先准备内置运行时（`npm run stage:mac` / `npm run stage:win`），再运行 `tauri build`。

::: warning 签名
Tauri 会把 `Herdr Core.app` 原样复制到 `dudu.app/Contents/Resources`，只签名外层应用，所以 Herdr 的签名仍然有效。不要用 `codesign --deep` 重新签名 `dudu.app`，那会替换掉它。
:::

### 内置运行时

- `npm run stage:mac` / `stage:win` 会把 `scripts/herdr-core.lock.json` 中固定的 Herdr Core 版本下载到 `~/.cache/dudu-build`，校验和不符时拒绝使用，在 macOS 上还会检查其 Developer ID 签名。缓存之后可以离线准备。
- `DUDU_HC_BIN=<herdr-core 二进制或 .app>` 改为打包一个开发版核心。
- `pmlib` 从 `scripts/vendor/pmlib-src.tar.gz` 中的固定副本解压。这个副本是 [pmlib](https://github.com/catundercar/pmlib) 的一个发布版本，`scripts/backend-source.lock.json` 记录它的 tag 和 commit；`node scripts/pin-pmlib.mjs --from <pmlib 仓库> --ref <tag>` 会从发布版本同时写出这两个文件。设置 `DUDU_PMLIB_SRC=<包含 pmlib/ 的文件夹>` 可以从其他源码树打包。打包的源码必须与 `scripts/backend-source.lock.json` 中的哈希一致。
- 运行时可用 `DUDU_PMLIB_PATH` 让 dudu 使用一份 `pmlib` 源码进行开发。

## 无界面守护进程

```sh
cargo build --manifest-path src-tauri/Cargo.toml --release --bin dudu-daemon
./src-tauri/target/release/dudu-daemon --help
```

在 Linux 上也可以这样构建。见[无界面守护进程](./daemon)。

## iPhone 与 iPad

iOS 应用正在 [TestFlight](https://testflight.apple.com/join/nNBZmnhb) 公测。如果要自己构建并签名：

1. 安装 Xcode 和 Rust 目标：
   ```sh
   rustup target add aarch64-apple-ios-sim aarch64-apple-ios
   ```
2. 在仓库中运行 `npm ci`。
3. 打开 Xcode 项目：
   ```sh
   open src-tauri/gen/apple/dudu-app.xcodeproj
   ```
4. 选择 `dudu-app_iOS` target，在 **Signing & Capabilities** 中选择你自己的团队（项目本身不带团队），再选择模拟器或你的设备。
5. 构建并运行。Xcode 的构建阶段会为所选目标构建网页界面（`npm run build`）和 Rust 库。

应用需要 iOS 15 及以上。然后把它[配对](./mobile#_3-配对)到你的 Mac。

## Android

```sh
ANDROID_HOME="$HOME/Library/Android/sdk" \
NDK_HOME="$HOME/Library/Android/sdk/ndk/27.2.12479018" \
JAVA_HOME="$HOME/Library/Android/sdk/jdk-21/Contents/Home" \
npx tauri android build --apk --target aarch64
```

按你的 SDK、NDK 和 JDK 路径调整。Android 构建按现状提供：它没有原生扫码，也没有局域网自动发现，请粘贴 `dudu://pair` 链接或手动输入地址和配对码。

## 本文档

文档是 `docs-site/` 中的一个 VitePress 站点：

```sh
cd docs-site
npm ci
npm run dev       # 实时预览
npm run build     # 输出到 docs-site/.vitepress/dist
```
