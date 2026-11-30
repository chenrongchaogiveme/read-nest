# Changelog

本项目所有重要变更都会记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Fixed

- 发布包包含 `CHANGELOG.md`；README 不再链接未随包发布的开发协作文档，避免发布 ZIP 内出现死链。

### Added

- 固定端口启动脚本 `start-readnest.ps1` 与双击入口 `start-readnest.cmd`：始终通过 `http://127.0.0.1:5577/index.html` 访问，端口占用时明确失败，不切换到 5500 或随机端口。
- `scripts/start-readnest.test.mjs`：覆盖固定端口、回环绑定、`NO_PROXY`、已有服务复用、占用失败与真实 PowerShell 探针。

### Changed

- README 快速开始改为固定端口启动脚本，并补充 `CHANGELOG.md` 入口与当前版本说明。

## [0.1.0] - 2026-11-30

### Added

- ReadNest 名称与统一页面标题、书架标题、导出来源。
- GitHub Actions CI：Windows + Node 24 + Python 3.13，自动运行完整基线与 handoff 自检。
- 零构建静态 ZIP 打包脚本与 GitHub Release 工作流。
- `handoff/STATE.md`、`handoff/rounds/R###.md`、`handoff/backlog.json` 与 `handoff.config.json` 组成的轻量交接结构。

### Changed

- 调度器支持配置化项目名、路径、状态文案、基线命令、权限白名单、互斥量与自动调度约束。
- 旧 `AI_HANDOFF.md` 收缩为迁移指路，历史内容完整归档。

### Security

- 敏感配置继续与普通设置分离，WebDAV / R2 漫游使用 AES-GCM 加密信封。

### Notes

- 真实云同步、PDF、AI 流式与完整用户数据回归仍为 NOT-RUN，将在后续版本补齐。
