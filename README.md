# AI Collaboration Audit

Review local Claude Code and Codex sessions to find collaboration friction, understand observable AI usage practices, and explore execution efficiency. Get evidence-based insights and practical suggestions without psychological profiling.

审视本地 Claude Code 与 Codex 会话，发现协作摩擦，了解可观察到的 AI 使用方式，并分析执行效率。提供基于证据的洞察和可实践的建议，不进行心理画像。

## Features · 功能

- Summarizes session, tool, error, token, and execution metrics. · 汇总会话、工具、错误、token 和执行指标。
- Reviews task framing, feedback, verification, and how users calibrate AI outputs. · 分析任务表达、反馈、结果验证及对 AI 输出的校准方式。
- Suggests prompt improvements; global rules change only after explicit approval. · 提供 prompt 改进建议；只有获得明确许可后才修改全局规则。

## Usage · 使用

Requires Node.js; no third-party packages are needed. Run from this directory:

需要 Node.js，无需安装第三方依赖。在本目录运行：

```bash
node analyze.js --days 30
```

By default, the analyzer reads local Claude Code and Codex session records and writes `~/ai-collaboration-audit-report.json` and `.md`. See [SKILL.md](SKILL.md) for setup, options, and analysis guidance.

默认读取本地 Claude Code 和 Codex 会话记录，并在用户目录生成 `ai-collaboration-audit-report.json` 和 `.md`。安装方式、参数及分析规范见 [SKILL.md](SKILL.md)。

## Privacy · 隐私

Reports may contain session titles, project or branch names, filenames, and extracted keywords. Review them before sharing. · 报告可能包含会话标题、项目或分支名、文件名及提取的关键词；分享前请先检查。
