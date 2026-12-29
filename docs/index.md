# CortexDB documentation

CortexDB is a local-first memory engine for AI agents. It tracks when a fact was true and when it was recorded, follows relationships between facts, and compiles context within a token budget.

## CortexDB 2.0.0

**[Download Studio](https://github.com/cndoin/CortexDB/releases/download/v2.0.0/CortexDB-Studio-2.0.0.zip)** · [CLI, SDK and checksums](https://github.com/cndoin/CortexDB/releases/tag/v2.0.0) · [Validation record (中文)](experiments/release-2.0.0.zh-CN.md)

![Studio shared spaces](images/studio/studio-en.png)

- [Quick start](quick-start.md) for the ZIP, CLI and source builds.
- [Studio 图文指南](studio.zh-CN.md) for conversation management, sharing and client setup.
- [Device migration / 换机迁移](device-migration.md) for protected exports and recovery.
- [Named Agent memory groups (中文)](agent-group-management.zh-CN.md) for read-only roles, overlapping projects, preview, apply and manual exports.
- [Earlier Studio beta.4 validation (中文)](experiments/studio-beta4-validation.zh-CN.md) for the previous local test run.
- [Per-group access and validation (中文)](experiments/agent-access-validation.zh-CN.md) covers read-only access, direct sharing, the new Inspector, package verification and status latency on Windows.
- [December 29 installed Inspector screenshots](experiments/readme-refresh-2026-12-29.md) document the synthetic UI capture and its provenance.
- [Project isolation](project-isolation.md) to run REST and MCP with project-scoped credentials.
- [Plugin development](plugins.md) for local stdio, project credentials and transport contracts.
- [MCP version compatibility](mcp-compatibility.md) for the supported handshake and the July 2026 protocol check.
- [VS Code extension](https://github.com/cndoin/CortexDB/tree/next/cortexdb-v2/editors/vscode) to search and capture project memory in the editor.
- [Local operations](local-operations.md) for capture, consolidation, vector encryption, key rotation and stability checks.
- [Evaluation and reproduction](benchmarks/routed-retrieval-2026-12-10.md) to inspect retrieval metrics and rerun the comparison.
- [Architecture decisions](decisions/README.md) to understand the storage and retrieval design.

中文入口提供项目介绍和开发进度。[中文 README](https://github.com/cndoin/CortexDB/blob/next/cortexdb-v2/README.zh-CN.md) · [开发路线图](https://github.com/cndoin/CortexDB/blob/next/cortexdb-v2/ROADMAP.md)
