# Cocos Creator · Rust 构建加速

[**下载最新版 rust-build-accelerator.zip**](https://github.com/TheShowMy/cocos-rust-build-accelerator/releases/latest/download/rust-build-accelerator.zip) · [SHA-256](https://github.com/TheShowMy/cocos-rust-build-accelerator/releases/latest/download/rust-build-accelerator.zip.sha256) · [所有版本](https://github.com/TheShowMy/cocos-rust-build-accelerator/releases)

在 Creator 原有的构建面板里加速自动图集、项目脚本编译和本地资源读写。Creator 继续处理资源序列化、最终脚本打包和平台适配。一个安装包支持 **Windows x64** 和 **macOS 11+（Apple Silicon、Intel）**，无需安装 Rust 或 Node.js。

## 安装和使用

1. 下载上方的 **rust-build-accelerator.zip**，保留 ZIP 格式。GitHub 自动生成的 Source code 压缩包缺少原生模块。
2. 打开目标项目，进入 **扩展 → 扩展管理器 → 项目**。
3. 点击导入按钮（3.5 为 **+**），选中 ZIP，找到 **Rust 构建加速** 并启用。请安装在项目中。
4. 打开原有构建任务，检查 **Rust 构建加速 → 图集与脚本加速**，点击原来的 **构建**。在构建日志中搜索 `[RustBuild]`，查看版本、耗时及缓存命中数。

| Creator 版本 | 适用范围 | 新任务默认值 |
| --- | --- | --- |
| 3.5.2 | Web Mobile、Web Desktop、微信小游戏、字节小游戏的 Release 构建 | 关闭，需勾选 |
| 3.8.8 | 注册到所有构建平台，按配置加速公共步骤。Debug 只做图集预读与校验 | 开启，已保存任务沿用原设置 |

仅针对上表两个补丁版本适配。预览、其他版本及不支持的主机使用 Creator 原流程。平台注册范围不代表逐个平台完成了实机验证。安装界面见 [Creator 3.5 官方说明](https://docs.cocos.com/creator/3.5/manual/zh/editor/extension/install.html) 和 [Creator 3.8 官方说明](https://docs.cocos.com/creator/3.8/manual/zh/editor/extension/install.html)。

**关闭加速**时取消任务中的勾选，直接重新构建即可。也可以在扩展管理器中禁用扩展。命令行构建可在现有配置的 `packages` 中设置 `"rust-build-accelerator": { "enabled": false }`，保留其他插件的配置。

## 加速范围

- **图集**按本次导入的资源计算分组、预读并校验帧。Creator 仍负责排版和生成图片。3.5.2 还会复用稳定的元数据顺序，对独立图集并行处理。
- **脚本**按源码、模块路径及编译条件缓存 TypeScript、CommonJS 转换、命名和压缩结果。未命中时可并行调用 Creator 随附的编译工具。特殊脚本布局沿用原编译。Source Map 开关使用不同缓存。
- **3.5.2 资源**在启用 MD5 Cache、输出到 `project://build` 或下一级目录时，可加速旧资源清理、读写与 MD5 后缀处理。调试任务走原流程。
- **3.8.8 资源**在常规 Release 下计算共享依赖与重定向。关闭 MD5 Cache 并输出到 `project://build` 时，支持批量写入标准 `assets` 目录。标准原生目录 `data/assets` 还会校验内容、复用未变化的文件并移除失效文件。特殊路径、远端包、纹理压缩等不满足条件的步骤沿用原处理。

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
