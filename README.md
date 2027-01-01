# Cocos Creator · Rust 构建加速

[**下载最新公开版 rust-build-accelerator.zip**](https://github.com/TheShowMy/cocos-rust-build-accelerator/releases/latest/download/rust-build-accelerator.zip) · [SHA-256](https://github.com/TheShowMy/cocos-rust-build-accelerator/releases/latest/download/rust-build-accelerator.zip.sha256) · [所有版本](https://github.com/TheShowMy/cocos-rust-build-accelerator/releases)

在 Creator 原有的构建面板里加速自动图集、项目脚本编译和本地资源读写。Creator 继续处理资源序列化、最终脚本打包和平台适配。一个安装包支持 **Windows x64** 和 **macOS 11+（Apple Silicon、Intel）**，无需安装 Rust 或 Node.js。

## 安装和使用

1. 准备好 **rust-build-accelerator.zip**，保留 ZIP 格式。GitHub 自动生成的 Source code 压缩包缺少原生模块。
2. 打开目标项目，进入 **扩展 → 扩展管理器 → 项目**。
3. 点击导入按钮（3.5 为 **+**），选中 ZIP，找到 **Rust 构建加速** 并启用。请安装在项目中。
4. 打开原有构建任务，检查 **Rust 构建加速 → 图集与脚本加速**，点击原来的 **构建**。在构建日志中搜索 `[RustBuild]`，查看版本、耗时及缓存命中数。

| Creator 版本 | 适用范围 | 新任务默认值 |
| --- | --- | --- |
| 3.5.2 | Web Mobile、Web Desktop、微信小游戏、字节小游戏的 Debug 和 Release 构建 | 关闭，需勾选 |
| 3.8.8 | 注册到所有构建平台，按配置加速 Debug 和 Release 的公共步骤 | 开启，已保存任务沿用原设置 |

仅针对上表两个补丁版本适配。预览、其他版本及不支持的主机使用 Creator 原流程。平台注册范围不代表逐个平台完成了实机验证。安装界面见 [Creator 3.5 官方说明](https://docs.cocos.com/creator/3.5/manual/zh/editor/extension/install.html) 和 [Creator 3.8 官方说明](https://docs.cocos.com/creator/3.8/manual/zh/editor/extension/install.html)。

**关闭加速**时取消任务中的勾选，直接重新构建即可。也可以在扩展管理器中禁用扩展。

## Debug 构建（自 3.3.0 起）

| 加速功能 | 3.5.2 Debug | 3.8.8 Debug |
| --- | :---: | :---: |
| 自动图集 | ✅ | ✅ |
| TypeScript 缓存 | ✅ | ✅ |
| 资源读写优化 | ✅ | ✅ |

上表适用于启用插件的常规 Web Mobile 构建，开启自动图集，使用默认脚本布局，输出到 `project://build`。支持开启 Source Map。构建任务中的 `debug: true` 可以加速，编辑器内部预览（`preview: true` 或平台为 `preview`）仍走原流程。

命令行或自动打包工具请将对应条目合并到现有任务的 `packages` 中，保留其他配置。3.5.2 需要显式开启。要停用时改为 `false`。

```json
{
  "packages": {
    "rust-build-accelerator": { "enabled": true }
  }
}
```

首轮会填充缓存。用相同参数再构建一次，在 `[RustBuild]` 日志中检查「图集资源预读」「TS 命中」以及 3.5.2 的「资源读取命中」「JSON 输出」或 3.8.8 的「资源输出」。插件仅预读本轮 Library，调试序列化和 MD5 后缀仍由 Creator 处理。

## 加速范围

- **图集**按本次导入的资源计算分组、预读并校验帧。Creator 仍负责排版和生成图片。3.5.2 还会复用稳定的元数据顺序，对独立图集并行处理。
- **脚本**按源码、模块路径及编译条件缓存 TypeScript、CommonJS 转换、命名和压缩结果。未命中时可并行调用 Creator 随附的编译工具。特殊脚本布局、热重载等沿用原编译。Debug 和 Release 分目录缓存，Source Map 开关分文件缓存。
- **3.5.2 资源**输出到 `project://build` 或下一级目录时，Debug 支持资源预读和批量写出。Release 仍需启用 MD5 Cache，同时支持旧资源清理和 MD5 后缀处理。
- **3.8.8 资源**常规构建支持计算共享依赖与重定向。输出到 `project://build` 时，Debug 及关闭 MD5 Cache 的 Release 支持批量写入标准 `assets` 或原生 `data/assets` 目录。仅符合条件的原生 Release 会按内容复用上轮文件。特殊路径、远端包、纹理压缩等不满足条件的步骤沿用原处理。

扩展依赖对应版本的 Creator 内部接口。首次切换时，3.5.2 中同名脚本入口的分块顺序及 MD5 后缀可能变化。正式发布前请用自己的工程对比构建产物和热更新清单。

## 性能参考

以下为 3.2.0 在 Windows 上的历史隔离测试，计时从启动 Creator 到进程退出。3.8.8 Web Mobile 使用相同的 38 个场景、11 个分包配置及已有的 Library，按下表顺序构建。

| 构建顺序 | 总耗时 | 图集阶段（约） | 项目脚本 |
| --- | ---: | ---: | ---: |
| 首次开启，无 Web 脚本缓存 | 336.8 秒 | 17 秒 | 42.2 秒 |
| 关闭加速 | 1,091.1 秒 | 726 秒 | 79.5 秒 |
| 再次开启 | 202.5 秒 | 15 秒 | 12.8 秒 |

三轮的 39,555 个输出文件路径与 SHA-256 一致。再次开启时命中 2,339 / 2,339 个 TS 模块。该样本主要受益于图集处理，首次开启还包含首次编译 Web 引擎的时间。另一组 3.5.2 微信小游戏测试中，原流程为 826.8 秒，已有脚本缓存时为 288.6 秒，29,585 个文件一致。

这些数据来自特定项目，CI 只做功能自检。小工程的进程启动和缓存写入开销可能超过节省的时间。建议固定构建参数，分别记录关闭、首次开启和再次开启的完整耗时。

## 常见问题

**没有看到加速日志？** 确认 Creator 的完整版本号、项目扩展已启用且任务已勾选。安装目录应为 `extensions/rust-build-accelerator`，其中应直接包含 `package.json`。若模块缺失或版本不符，日志会提示回退原因。

**macOS 无法加载？** 通用二进制使用本地签名，未经 Apple 开发者签名或公证。请先核对下载来源与 SHA-256。若跨系统复制后丢失执行位，可在扩展目录执行 `chmod +x resources`。系统策略禁止加载时可关闭扩展。

**如何清理缓存？** 退出 Creator 后移走项目中的 `temp/rust-build-accelerator` 即可。开启 Source Map 时缓存可能包含源码，请勿提交缓存。遇到图集缺帧或输出校验错误时，应修复问题或关闭加速后重新构建，避免使用失败任务的产物。

## 从源码构建

使用稳定版 Rust 和 Node.js 24。Windows x64 需要 MSVC 工具链，执行 `.\build.ps1`。macOS 需要 Xcode 命令行工具，执行 `rustup target add aarch64-apple-darwin x86_64-apple-darwin` 和 `./build-mac.sh`。两个脚本都会用 `native/Cargo.lock` 测试并编译本机程序。执行 `node ci/smoke.cjs` 检查脚本、原生模块和资源读写。

将两套脚本生成的四个二进制文件放在仓库根目录，运行 `python3 ci/package.py` 生成 `dist/rust-build-accelerator.zip` 和校验文件。每次推送和 PR 都会由 GitHub Actions 构建。发布时先更新 `package.json` 的版本，待主分支检查通过后推送匹配的 `vX.Y.Z` 标签。

[MIT License](https://github.com/TheShowMy/cocos-rust-build-accelerator/blob/main/LICENSE)
