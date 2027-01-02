# Local capture and consolidation

For a new computer, follow [Device migration](device-migration.md) for password-protected Studio transfers, complete database backups, key handling and conflict recovery.

## Capture document changes

```sh
cortexdb capture-watch ./docs ./runtime-logs
cortexdb capture-watch ./docs --once --state ./docs-capture.sqlite
cortexdb capture-file ./report.pdf ./decisions.docx ./guide.html
cortexdb capture-tests ./results/junit.xml
cortexdb capture-git-diff HEAD --repo ./project
```

### Send extracted candidates to review

All six capture commands support `--queue`. Without it they retain preview output. Use a standalone database or a project REST endpoint. The examples submit to different destinations and use separate checkpoints.

```sh
cortexdb capture-watch ./docs --once --queue --db ./notes.db --state ./local.state --topic architecture
cortexdb capture-watch ./docs --queue --rest http://127.0.0.1:7333 --tenant acme --project search --token-file ./private/writer.token --state ./project.state
cortexdb capture-file ./guide.pdf ./design.docx --queue --db ./notes.db
cortexdb capture-tests ./results/junit.xml --queue --db ./notes.db
cortexdb capture-git-diff HEAD --queue --db ./notes.db
cortexdb capture-local-model ./notes.md --model qwen3:8b --queue --db ./notes.db
cortexdb capture-ocr ./scan.png --queue --db ./notes.db
```

Keep tokens, databases and their sidecars outside the watched tree. Use a trusted server, HTTPS outside loopback, and a project writer token. Project requests include both tenant and project headers. No redirects are followed. The watcher reads the token at startup. Restart after rotation.

Queue mode emits counts and skipped inputs without printing candidate bodies. Each successful submission creates or reuses a review entry. Open the Inspector review panel or use `memory_manage` with `op=candidate_list`. A reviewer must supply evidence and approve before a new fact becomes searchable. A removed source file does not retract approved facts.

Each item commits independently. If the queue fills, the connection fails or a receipt is invalid, the command exits without advancing the checkpoint. Resolve the issue and repeat with the same arguments. The watcher retries HTTP 429 up to three times for Retry-After values of 1–60 seconds. Retry IDs depend on the screened content, provenance and topic, and use the current project token or local encryption key when present. Replaying after key or token rotation, changing the working directory or changing source labels can create new candidates. Use separate checkpoints for each destination, topic and preview.

### Review in an SDK

TypeScript clients expose `submitCandidate(content, { requestId, topic, provenance })`, `listCandidates({ state, after, limit })` and `reviewCandidate(id, decision, evidence)`. Python clients use `submit_candidate(content, request_id)`, `list_candidates(state, after=cursor)` and `review_candidate(candidate_id, decision, evidence)`. Generate a UUID once per submission and reuse it on retries. Pass the previous page's non-null `next` value as `after`. The default page lists pending candidates.

A project writer may submit. Use a separate admin credential for review. Verify the source first. For example, a reviewer may supply `[{"kind":"test","ref":"build 481 / storage integration"}]` after confirming the referenced test. Check the returned state after `approve`. Insufficient evidence leaves the candidate pending. Use `reject` to discard a draft.

### Connect a plan to results, failures and fixes

Generate a random task UUID once and reuse it across submissions. Use a separate request UUID for each candidate. The task ID appears in indexed session metadata as `task:<uuid>`, so keep confidential names out of it.

```sh
cortexdb capture-file plan.md --queue --db notes.db --task-id 5c41af19-2134-41e1-9188-cbf30127c620 --task-stage plan
cortexdb capture-tests results.xml --queue --db notes.db --task-id 5c41af19-2134-41e1-9188-cbf30127c620 --task-stage verification
```

Supported stages are `plan`, `outcome`, `failure`, `cause`, `fix` and `verification`. Assign one stage per batch. When using `memory_manage` or `POST /v1/manage` with `op=candidate_submit`, provide `task_id` and `task_stage` together. TypeScript accepts `task: { id, stage }` and Python accepts `task_id` and `task_stage`. Inspect the labels in the review panel before approving each observation.

To read accepted observations in commit order, send the following body to the same management endpoint.

```json
{"op":"task_history","task_id":"5c41af19-2134-41e1-9188-cbf30127c620","limit":25}
```

Pass a non-null `next` as `after_commit`. SDK methods are `taskHistory` and `task_history`. Project readers see current approved text and stage, without the evidence references reserved for administrators. The result omits archived, invalidated, superseded and edited text. It is a current view of reviewed observations. Use the commit ledger for historical changes. A common task identifier groups observations without asserting causation.

Task history requires at least one piece of evidence from the last 90 days. For a fix that depends on a specific runtime, include for example `"runtime":{"os":"linux","engine":"node","version":"22.1"}` in both requests. Each specified field must match exactly, including case. Extra caller fields are allowed. The optional fields are `os`, `arch`, `engine` and `version`. A version requires an engine. TypeScript uses `task.runtime` on submission and `taskHistory(id, {runtime})` on read. Python takes the keyword `runtime` on both calls.

Queue capture accepts the corresponding flags `--task-os linux --task-arch arm64 --task-engine node --task-version 22.1`. Changing these constraints requires a separate watch state file.

The reserved session prefix `scoped-task:` keeps these fixes out of ordinary ranked search. Explicit history and administrative exports can still include them. Caller-supplied runtime labels filter relevance and confer no access rights. Ordinary unscoped facts retain their normal search lifetime.

### Watcher behavior

The first scan emits a JSON Lines record with source paths, skipped paths and extracted candidates. Later records reflect changed files or confirmed removals. The command uses filesystem notifications and rescans every 30 seconds to catch missed events. Adjust the interval with `--interval-ms` and the per-scan file limit with `--max-files`. Use `--state <file>` to resume across restarts, including with `--once`. Reuse the same input roots and state file to report files added, edited, or deleted while the watcher was stopped. Without `--state`, each run begins with a fresh scan.

Text documents use the existing candidate extractor and redaction. For `.log` files, capture groups repeated `ERROR`, `FATAL` and `CRITICAL` lines, records the first line and reports the count in that file snapshot. The result describes an observation. Review candidates and supply supporting evidence before promoting them through `memory_manage`. The optional SQLite checkpoint stores file paths and fingerprints. It advances after each JSONL record is written to stdout, so a crash before the checkpoint commits can replay the last record. Deduplicate downstream if needed. Use a separate state file for each watcher. Keep redirected JSONL output outside the watched directories to avoid feeding its own output back into capture.

`capture-file` is the local batch command for HTML, PDF, DOCX and plain text. HTML capture reads UTF-8 source and skips scripts, styles and elements marked as hidden. The parser reads HTML as data and does not execute scripts, apply CSS or fetch linked resources. PDF capture requires Node.js 22.13 or later in the 22.x series, or Node.js 24 and later. The parsers run in workers with a time limit and extract text without rendering HTML or loading remote resources. The binary-document cap is 10 MiB per file and the PDF page cap is 250. Use the explicit OCR command for scanned PDFs. The watcher handles text formats, and regular REST/MCP document import uses the existing text parser.

`capture-tests` reads UTF-8 JUnit XML reports and counts passed, failed, error and skipped test cases. It emits low-confidence candidates for the report totals and up to 100 distinct failing or errored cases. Candidate text includes redacted test names. Stack traces and test output are excluded. Each candidate points to its source report, with a line number for a failing case, and remains available for review before promotion. The command accepts up to 50 reports of 4 MiB each and reports invalid input separately. If none are readable, it exits with status 1.

`capture-git-diff` reads local commits and emits per-file and total line counts, preserving binary changes as counts without exposing patch contents. It compares merges to their first parent and root commits to an empty tree. It reports at most 200 file paths per commit and accepts up to 20 commit IDs. The candidate summary carries the full commit ID for review. Git rename detection is disabled, so a rename appears as a removal and addition.

## Select candidates with a local language model

```sh
cortexdb capture-local-model ./decisions.md --model qwen3:8b
```

Start a local OpenAI-compatible server with the requested model installed. The command sends credential-screened text to `127.0.0.1:11434/v1/chat/completions` by default. Set `--port` to select a different local instance. The model returns source line numbers, and CortexDB builds candidates from the corresponding lines. It keeps the source path and line number locally and never promotes candidates automatically. A run reads up to 10 text files, each up to 12 KiB. [Ollama local API](https://docs.ollama.com/api/openai-compatibility#local-server-usage)

### Reproduce the local selection check

With a running loopback model endpoint, use `node scripts/check-local-extraction.mjs <model> <port>` from the built checkout. For a CPU-only GGUF check without a persistent daemon, install the optional runner in a separate directory and use a trusted local model file.

```sh
npm install --prefix ./model-tools --ignore-scripts node-llama-cpp@3.22.4
node scripts/check-gguf-extraction.mjs ./model-tools /path/to/model.gguf
node scripts/check-gguf-extraction.mjs ./model-tools /path/to/model.gguf --additional
```

The runner uses a prebuilt CPU binding, four threads, a 2,048-token context and a JSON schema for line numbers. It passes only fixed synthetic examples to a temporary loopback endpoint, then checks the selected text and source line against the pending queue. It also checks that no submitted facts are searchable. Scores measure the complete selection pipeline, including rule-based filtering, not the raw model alone.

With Qwen2.5-0.5B-Instruct Q4_K_M (SHA-256 `74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db`), the initial five fixtures produced seven correct selections and ten extras. After adding an example and filtering questions and greetings, the same cases produced nine correct selections and no extras. The missed sentence attributed a failed deployment to a migration timeout. Five additional fixtures produced eight correct selections with no extras. These small engineering fixtures do not establish general extraction quality. Review the underlying sources before approving any observation.


## Capture text from scans

```sh
cortexdb capture-ocr ./scan.pdf ./whiteboard.png --lang eng+chi_sim
```

The default native engine requires Tesseract and the requested language data locally. PDF inputs also require Poppler's `pdftoppm` on PATH. The command accepts PNG, JPEG, BMP and PDFs. It processes up to 20 files, caps input at 10 MiB per file, and limits PDFs to 12 pages. Results contain reviewable candidates with source paths and PDF page numbers. Intermediate PDF images are removed after processing. [Tesseract language options](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html) · [Poppler rendering options](https://manpages.debian.org/bookworm/poppler-utils/pdftoppm.1.en.html)

For machines without the Tesseract executable, install the optional offline WebAssembly engine and language packs in a private tools directory. The CLI resolves the packages through Node's module search path. The WebAssembly engine still needs Poppler for PDF input.

```sh
npm install --prefix ./ocr-tools --ignore-scripts tesseract.js@7.0.0 @tesseract.js-data/eng@1.0.0 @tesseract.js-data/chi_sim@1.0.0
export NODE_PATH="$PWD/ocr-tools/node_modules"
cortexdb capture-ocr ./scan.png --ocr-engine wasm --lang eng+chi_sim --queue --db ./notes.db
```

In PowerShell use `$env:NODE_PATH = (Resolve-Path ./ocr-tools/node_modules).Path` in place of the export. The worker loads local language files without CDN lookup, runs in a separate process with a 30-second deadline per image or page, and leaves its candidates pending. Adjacent Chinese characters split by horizontal OCR whitespace are rejoined before extraction. Preserve the source image for manual verification.

To reproduce the bilingual integration check from a built checkout, run `node scripts/check-ocr.mjs` with the same NODE_PATH. Use `--image-only` if Poppler is absent. The fixture tests two sentences, with no claim about noisy scans, handwriting or general OCR accuracy.


## Import and export Markdown in Inspector

In **Management → Import & export**, download Markdown to review memory in a text editor. The download carries fact text, IDs, topics, validity dates, and rule markers. Use the SQLite backup workflow to preserve the complete database, including the commit ledger. Markdown downloads contain plaintext even when the database is encrypted.

Upload a Markdown file up to 8 MiB and preview its additions, skipped IDs, rules, and parser warnings before confirming. The merge skips previously allocated IDs. Use a new ID to add a separate fact, or use the Inspector correction workflow to revise an existing memory.

## Edit scoped Inspector policies

In the policy editor, enter any applicable projects, environments, action words, and principals under **Scope**. Separate multiple values with commas. The verifier accepts a project, environment, and principal for a proposed action and reports how many scoped rules were skipped. A host hook uses the scope specified when it was installed.

## Select a local embedding model

**Intel macOS (x64):** the bundled ONNX Runtime Node 1.30.0 lacks the Intel macOS binding, so local neural embeddings are unavailable. Use the default lexical retrieval (leave `CORTEXDB_NEURAL` unset); exact token budgeting still works with `CORTEXDB_TOKENIZER_PATH` and local `tokenizer.json` / `tokenizer_config.json`. The optional USearch 2.26.5 index is also disabled before native loading because Intel CI observed process crashes; HNSW requests use exact scoped scoring instead. The Inspector displays this limitation and disables neural activation rather than asking users to reinstall existing model files. These limitations do not apply automatically to Apple Silicon. Recheck real native support before restoring either backend.

The default is `Xenova/all-MiniLM-L6-v2`, bundled with CortexDB. Install the optional multilingual encoder into a model root outside the npm package directory. The installer verifies the fixed-revision SHA-256 of every file and reuses existing verified files. Add `--mirror` to fetch from HF-Mirror if the primary host is unreachable. The same checksums apply. Copy the bundled `Xenova/all-MiniLM-L6-v2` directory into the same root to switch between both encoders. [Pinned multilingual ONNX repository](https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/tree/2c4055b12046f11709e9df2c122e59ffbdc2f900)

```sh
cortexdb model-install ./local-models --dtype q8
cortexdb model-install ./local-models --dtype q4
```

Set `CORTEXDB_MODEL_DIR` to the model root. The Inspector model panel lists the available models and lets you switch between installed encoders. The previous encoder serves requests until the selected model has warmed up successfully. Each model uses a separate vector cache in the same database. Inspector model selection lasts for the current process.

For MCP and REST, set `CORTEXDB_NEURAL=1` and optionally `CORTEXDB_EMBEDDING_MODEL=Xenova/paraphrase-multilingual-MiniLM-L12-v2` before startup. The default is CPU inference with q8 weights. Set `CORTEXDB_EMBEDDING_DTYPE=q4` to select a separately installed q4 variant. Set `CORTEXDB_EMBEDDING_DEVICE` to `cuda`, `dml`, or `coreml` to request that execution provider from a compatible ONNX Runtime installation. Multilingual retrieval quality, quantization comparisons, and GPU execution remain acceptance items.

Use the same evaluation corpus for both quantization runs, with separate output files. The JSON records the requested model, dtype, device and local file digests.

```sh
npm run benchmark -- --local-neural --model-dir ./local-models --model Xenova/paraphrase-multilingual-MiniLM-L12-v2 --dtype q8 --suffix -q8
npm run benchmark -- --local-neural --model-dir ./local-models --model Xenova/paraphrase-multilingual-MiniLM-L12-v2 --dtype q4 --suffix -q4
```

The Inspector **Token usage** panel totals same-origin Inspector compile requests in the active SQLite database. The counters persist across restarts and can be reset from the panel. The counters store numeric usage by category and exclude query and context text.

## Compare Chinese model quantization

Use the three dev Parquet files under `queries`, `corpus` and `data` from [T2Reranking revision 961bdb2](https://huggingface.co/datasets/mteb/T2Reranking/tree/961bdb293be4d697193d006dfd4a1b88a69b0d74). Install DuckDB in a Python environment for preparation. Both runs use CPU inference with the same 256 queries and 4,178 candidates. The sampler orders query IDs by SHA-256 and hashes document IDs before sorting to avoid ordering candidates by their relevance labels.

```sh
python scripts/prepare-t2.py ./T2Reranking ./t2-256.json
node --import tsx scripts/compare-quantization.ts ./t2-256.json ./local-models q8 ./t2-q8.json
node --import tsx scripts/compare-quantization.ts ./t2-256.json ./local-models q4 ./t2-q4.json
```

Each timing includes encoding the query and all its candidate passages and ranking them by cosine similarity. The report records reciprocal rank, first-result relevance and the fraction of positive passages in the top ten. These measurements apply to reranking the supplied Chinese candidates.

## Compare context budgets with a local model

Point `CORTEXDB_TOKENIZER_PATH` at the [Qwen tokenizer](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct/tree/7ae557604adf67be50417f59c2c2f167def9a775) directory. Pass the local LoCoMo JSON, a private results path, the [llama.cpp b13171](https://github.com/ggml-org/llama.cpp/releases/tag/b13171) completion executable and the [Qwen GGUF](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/tree/9217f5db79a29953eb74d5343926648285ec7e67) file.

```sh
node --import tsx scripts/compare-context.ts ./locomo10.json ./paired-answers.json ./llama-completion ./qwen2.5-0.5b-instruct-q4_k_m.gguf
```

The script selects ten evenly spaced single-hop questions per conversation, retrieves up to 20 candidates with the same clock, and compares an 8,192-token ceiling with 60% of the initial compiled response cost. Both prompts contain the compiled text, identical instructions and the question. The completion process reports actual prompt tokens, including chat formatting. The report tracks normalized exact answer matches, gains and losses, and generation truncation. Keep the report local because it includes generated answers.

## Evaluate retrieval on public conversation datasets

Download the LongMemEval_S JSON from the dataset authors and pass its local path. Each question uses its own in-memory database. The corpus contains only prior sessions and excludes evidence labels from indexed content. The report compares BM25, Blended, and Routed. Add `--local-neural` to also run the semantic mode and use the same local encoder in the other CortexDB modes. [LongMemEval dataset and schema](https://github.com/xiaowu0162/LongMemEval#-dataset-format)

```sh
npm run benchmark -- --longmemeval ./data/longmemeval_s.json --local-neural --top-k 10 --output-dir ./data/benchmarks
npm run benchmark -- --locomo ./data/locomo10.json --local-neural --top-k 10 --output-dir ./data/benchmarks
```

On LoCoMo, add `--compare-ann` to compare the dense index candidates with exact cosine neighbors. This run encodes all dialogue turns once and tests both unfiltered and single-session candidate sets. Each result records whether the requested index fell back to exact search.

```sh
npm run benchmark -- --locomo ./data/locomo10.json --local-neural --compare-ann --model-dir ./local-models --model Xenova/paraphrase-multilingual-MiniLM-L12-v2 --dtype q8 --device dml --top-k 10 --output-dir ./data/benchmarks
```

The default is 60 evenly sampled questions. Use `--limit` to change the sample size. Install the optional `usearch` dependency to exercise native HNSW. [Dense index measurements](benchmarks/routed-retrieval-2026-12-10.md#dense-index-comparison)

LoCoMo evaluates evidence at the dialogue-turn level and includes existing image captions as text. Each conversation uses a separate in-memory database. Category 5 contributes to the abstention summary. [LoCoMo dataset](https://github.com/snap-research/locomo/tree/main/data)

Each report includes ranked evidence IDs per question, Recall@K, MRR@K, and retrieval P95. It also counts empty results and false abstentions on answerable questions, alongside answerability verdicts on abstention cases. Model preparation time is reported separately. These metrics describe evidence retrieval. The runners generate no answers and make no inference API calls.

## Project hook installation

From the target project root, preview the commands before applying them. Use a stable CortexDB installation. Replace `claude` with `codex` for Codex. Use the same database as the MCP server.

```sh
cortexdb hooks --agent claude --db ./memory.db --guard --project atlas
cortexdb hooks --agent claude --db ./memory.db --guard --project atlas --apply
cortexdb hooks --agent claude --db ./memory.db --guard --project atlas --remove --apply
```

The first command previews `UserPromptSubmit` and `PreToolUse`. Omit `--guard` and its scope options for prompt references alone. Scope options are `--project`, `--principal` and `--environment`. The second command merges groups into the project’s `.claude/settings.json` or `.codex/hooks.json`, backing up existing settings beside the file. The third removes matching generated groups. Repeat the same arguments when removing. Keep local paths and backups out of source control. Codex needs Node on PATH. Review generated commands with [Codex /hooks](https://learn.chatgpt.com/docs/hooks) before trusting them. Check that the host can open the database and access its key before enabling shell checks.

## Suggest memory references from Agent hooks

Add this entry to the project’s `.codex/hooks.json` for Codex or merge it into `.claude/settings.json` for Claude Code. Use the absolute path to the same local project database as the installed CortexDB MCP server.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "cortexdb hook-context --db \"/absolute/path/to/project.db\"",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

The hook queries the project database in read-only mode and returns up to five generated memory IDs for the client to inspect through MCP. It keeps the prompt and memory text out of its output and does not record an access event. For encrypted databases, make the existing key available to the hook process with `CORTEXDB_KEY_FILE` or `CORTEXDB_ENCRYPTION_KEY`. A missing database, unavailable key, or unmatched prompt leaves the client free to continue. [Codex hooks](https://learn.chatgpt.com/docs/hooks) · [Claude Code hooks](https://code.claude.com/docs/en/hooks#userpromptsubmit)

## Enforce project rules before Agent shell calls

In the same project hook configuration, merge this entry into the `hooks` object.

```json
{
  "PreToolUse": [
    {
      "matcher": "Bash|PowerShell",
      "hooks": [
        {
          "type": "command",
          "command": "cortexdb hook-guard --db \"/absolute/path/to/project.db\" --project my-project",
          "timeout": 10
        }
      ]
    }
  ]
}
```

The hook checks supported shell calls against the built-in rules and the active project rules, using the same evaluator as `memory_verify`. It denies a call when a rule blocks it, requires operator confirmation, or cannot be evaluated. A policy database error also denies the matched shell call. Other tool types remain governed by the host’s own permissions. Use `--principal` and `--environment` when your policies rely on those values. [Codex tool hooks](https://learn.chatgpt.com/docs/hooks#pretooluse) · [Claude Code tool hooks](https://code.claude.com/docs/en/hooks#pretooluse)

## Install Roo Code and GitHub Copilot MCP configuration

Use `cortexdb install --target roo-code` for the Roo Code global settings. For the native Copilot settings shared by VS Code and the Copilot CLI, use `cortexdb install --target copilot`. Add `--dry-run` to see the resolved destination. Copilot keeps any existing tool list for the CortexDB server. [Roo Code MCP](https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/) · [Copilot MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)

## First-run setup (Node 22+)

Install a trusted, pinned CortexDB release or reviewed Git commit, and make a
supported Node.js executable available on your local machine. On Windows, open
PowerShell; on Linux/macOS, use your normal terminal. Verify the runtime and CLI
before modifying any Agent settings:

```powershell
node --version
cortexdb --version
cortexdb install --target codex --dry-run
cortexdb install --target codex
cortexdb doctor --target codex
```

The same commands work in POSIX shells; use the actual target name for your Agent.
If its config is not found, open the Agent once, then run
`cortexdb install --target codex --create --dry-run` and apply without `--dry-run`
only after reviewing the destination. The preview is read-only. A real install
that skips every requested profile and creates no project registration exits
nonzero. A matching existing installation is success and is not rewritten.
Use the custom path option below for nonstandard profiles rather than guessing.

The configured command points to the absolute Node executable of a compiled
CortexDB CLI, helping GUI/terminal Agents that do not inherit the same PATH.
Regenerate after relocating Node or CortexDB. A source checkout uses the
development fallback; build the CLI for durable installation. Restart the Agent
only after successful registration, then use its native MCP list or status view.
Trust and permission dialogs remain under your control. The PowerShell example is
documented for Windows; this adapter revision was tested on Linux fixtures, not
a new Windows desktop or signed-in Agent session.

After the normal Agent has created its database, optionally verify local MCP
discovery without starting or signing into that Agent:

```powershell
cortexdb doctor --target codex --probe
```

Repeat the same `--db`, `--share-group`, `--isolated`, `--project-only`, `--config`, or `--core-tools` arguments
used during installation, if any. This checks the exact matching generated Node
launcher and selected existing database, **with read-only and neural-disabled
safety overrides**. It does not call memory tools, mutate memory contents, or
write Agent configuration. SQLite can still use journal/shared-memory sidecars
while opening an existing database. The probe has an 8-second discovery deadline
plus child shutdown, suppresses raw server logs, and fails rather than creates a
missing database or executes a customized registration. Advanced configurations
(including encryption/tenancy settings and custom client environment) should be
validated from the native Agent instead. Successful local tool discovery does
not verify native Agent approvals, settings scopes beyond the selected file,
model sign-in or tool execution.

For scripts and onboarding checks, use `cortexdb doctor --target codex --json`
(optionally with `--probe` after the database exists). The output for a valid
invocation is exactly one JSON object: schema version 1, target, scope, runtime,
overall status, exit code, and machine check IDs/reason codes. It deliberately
omits paths, environment values, client configuration and raw errors.

- `ready`: the normal static checks match; if `--probe` was requested, local
  read-only discovery also succeeded. An existing DB must pass the ordinary
  readable/writable file check (even for a requested read-only probe) as well
  as its parent-directory check. These are OS access checks, not a guarantee
  against later locking or permission changes. Without a probe, doctor does not
  inspect DB contents or verify that the native client can start.
- `first_use`: registration matches and the database path is creatable, but the
  database does not exist yet. It is not created by this command.
- `not_ready`: selected registration/runtime is not ready, no optional agents
  matched in an inventory-wide check, or the requested probe did not succeed.

Exit codes are the same as the human-readable doctor: explicit target or probe
failure is nonzero, while default all-agent inventory can exit zero with no
optional registration matched. Check `status` as well as the exit code when
deciding readiness. Invalid command arguments return a nonzero exit with a
diagnostic on stderr rather than a readiness report.

## Install in a single project or print a configuration

For additive named membership and per-group roles, see [overlapping Agent group management](agent-group-management.zh-CN.md). With the development build, `memory-group join studio --target claude-code --access read-only --dry-run` previews a reader while retaining the private store. Initialize the group with a writer first. The following options configure a single default store. Native configurations default to independent per-Agent files. Use `--share-group <name>` to opt selected clients into a common database, or `--isolated` to restore the private store (ignores inherited database overrides). The generic `.mcp.json` is readable by several hosts, so `--project` and any resolved generic `.mcp.json` (including Claude Code / Copilot `--project-only`) require an explicit database/group selection. Stop and restart affected clients. No old data is automatically migrated. Inspect actual installed registrations with matching doctor flags; use `ui --target <agent> --isolated` or `ui --share-group <name>` to select a store. This is local file routing, not an OS security sandbox.

Use `cortexdb install --target <agent> --project-only --dry-run` to preview a
workspace-only registration without writing any user profile configuration. Remove
`--dry-run` to apply. The supported target paths are:

| Target | Workspace path |
| --- | --- |
| Claude Code, GitHub Copilot CLI | `.mcp.json` |
| Cursor | `.cursor/mcp.json` |
| Codex | `.codex/config.toml` |
| Gemini CLI | `.gemini/settings.json` |
| OpenCode V2 | Existing `.opencode/opencode.json(c)` or `opencode.json(c)`; otherwise `.opencode/opencode.json` |
| Continue | `.continue/mcpServers/cortexdb.json` |

For a custom agent profile, `cortexdb install --target gemini --config /absolute/path/settings.json --dry-run` previews an explicit file; the matching `doctor --target gemini --config /absolute/path/settings.json` checks it. Custom paths require a single named target and cannot be combined with project options. Codex honors non-empty `CODEX_HOME` only when it identifies an existing directory, matching the [official resolver](https://github.com/openai/codex/blob/main/codex-rs/utils/home-dir/src/lib.rs); invalid overrides fail without falling back or creating files.

The older `--project` flag retains its behavior of adding a project `.mcp.json`
in addition to the selected global installation. Project configurations reference the
installed executable and database on the current machine; review and exclude local
paths, credentials, and backup files from source control. Trust and approval controls
remain each client's responsibility.

For Gemini CLI and OpenCode V2, use `cortexdb install --target gemini` or
`cortexdb install --target opencode`. The installer supports ordinary JSON files;
existing JSONC comments or incompatible layouts require manual merge rather than
silent reformatting or migration. For older OpenCode V1 use
`cortexdb mcp-config --target opencode-v1` and manually merge the generated snippet.
`mcp-config --target <agent>` prints a native configuration fragment without writing
files; Codex emits TOML, other targets emit JSON. With compiled CLI builds, it records
the absolute Node executable that launched the CLI and the database path. Regenerate
the configuration after moving Node or CortexDB.

`cortexdb doctor --target <agent>` or `cortexdb doctor --target <agent> --project-only` checks a named profile or workspace and fails if the expected registration is missing, disabled or different. Plain `cortexdb doctor` distinguishes missing files, a configuration already matching the
current launcher and database, and settings requiring review. It does not launch
external Agents or bypass their approvals. An existing config alone is not a verified
connection. Gemini/OpenCode support in this change is schema/fixture-tested;
live native clients must be verified separately. For real Codex CLI config discovery in a disposable profile, run `node scripts/check-native-codex-registration.mjs /path/to/codex` after building. It verifies the alternate CODEX_HOME and preserves a separate default config sentinel. No cloud model login is required. For a local stdio protocol check of the exact generated launch commands, run `npm run build:cli` then `node scripts/check-agent-configs.mjs`: it exercises 20 native/export shapes through the MCP SDK with isolated database files, without requiring a model account.

[Gemini MCP](https://geminicli.com/docs/tools/mcp-server/) ·
[Gemini configuration](https://geminicli.com/docs/reference/configuration/) ·
[OpenCode V2 MCP](https://opencode.ai/docs/mcp-servers/) ·
[OpenCode locations](https://opencode.ai/docs/config) ·
[Cursor MCP](https://cursor.com/guides/coding-agent-mcp) ·
[Copilot CLI MCP configuration](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers)

## Use CortexDB in Continue, OpenClaw, Hermes, DeepSeek Harness or LangChain

From a Continue workspace, run `cortexdb install --target continue --create --db ./memory.db`. The installer writes only CortexDB’s dedicated workspace file. [Continue MCP setup](https://docs.continue.dev/customize/deep-dives/mcp)

For direct Python retrieval and LangGraph review nodes see the [Python SDK](https://github.com/cndoin/CortexDB/blob/next/cortexdb-v2/sdk/python/README.md).

For the other clients, run `cortexdb mcp-config --target <client> --db ./memory.db`. The output includes the absolute MCP entry point and database path for this machine. For Continue CLI, use `--target continue-cli` and append the named entries from the generated `mcpServers` array to your assistant configuration. The `continue` target emits a workspace JSON map for the editor. For OpenClaw, merge the generated server entry into `mcp.servers`. For Hermes, merge it into the `mcp_servers` mapping in the selected profile’s `config.yaml`. For LangChain or LangGraph, load the JSON object and pass it to the MCP client constructor. The command only prints configuration. [OpenClaw MCP](https://docs.openclaw.ai/tools/mcp) · [Hermes MCP](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/mcp.md) · [LangChain MCP adapter](https://github.com/langchain-ai/langchain-mcp-adapters)

DeepSeek Harness is export-only: `cortexdb mcp-config --target deepseek-harness --db ./memory.db --core-tools > cortexdb.cordis.yml` emits a standalone Cordis patch-list overlay using the documented `@deepseek-ai/dsh-mcp-client` plugin. Preview with `dsh web --patch ./cortexdb.cordis.yml --dump-config` then launch with `dsh web --patch ./cortexdb.cordis.yml`. On Windows PowerShell 5 use an explicit UTF-8 text writer, not its default UTF-16 redirection. Merge one `insert` patch into the appropriate existing profile only after review; do not add a duplicate `serverName` or overwrite other plugins. `install` and `doctor` reject this export-only target rather than infer a host config path. [DSH memory MCP guide](https://deepseek-harness.github.io/deepseek-harness/guide/mcp-memory). The keyless optional check `node scripts/check-native-dsh-registration.mjs /absolute/path/to/@deepseek-ai/dsh/lib/bin.js` exercises actual DSH CLI config composition and the published native client/registry, not Desktop GUI or model calls.

## Audit Agent configuration installs

Use `cortexdb install --target codex --audit-log ./config-changes.jsonl` to record the attempted target, outcome and backup path. The log excludes configuration contents. `--project` includes the project MCP file in the same audit. `--dry-run` leaves configuration and audit files untouched.

Preview an install before changing an existing agent: the preview reports create, update, unchanged or skip, and checks config syntax and supported layouts. A successful preview does not prove that later filesystem writes will succeed. A malformed preview flag (such as `--dry-run=false`) is an error, never a real installation.

An actual changed Agent config gets a timestamped sibling backup before replacement. If recovery is necessary, stop the Agent, inspect the backup and restore the desired file yourself; do not select a backup by filename alone. Re-running an unchanged install does not make another backup. On POSIX, existing file permission bits are preserved and new config files start private. Windows ACLs are governed separately by the host. Symlinked config or rules files are not replaced: review and edit the intended target explicitly.

The Codex TOML installer updates the standard command, args and environment keys in ordinary table layouts, preserving unrelated server options and custom environment settings. It rejects ambiguous inline/dotted definitions or unsupported multiline layouts rather than guessing. If `init-rules` finds unmatched or repeated CortexDB protocol markers, correct the marker pair manually before retrying; it will not append another block or delete intervening prose.

For changes made outside the installer, run `cortexdb config-watch ./project/.mcp.json ./project/.claude/settings.json` and retain its JSON Lines output in your local logging system. The first scan emits a baseline. Later records report content or file-status changes. They contain paths and timestamps, with no file contents or claims about who made the change. Notifications and periodic scans detect replacements while the watcher is running. Add `--once` to inspect the current file status and exit.

## Consolidate project memories

```sh
cortexdb db-consolidate --db ./memory.db --policy 'archive-idle:2592000000'
cortexdb db-consolidate --db ./memory.db --policy 'archive-idle:2592000000' --interval-ms 3600000 --archive
```

Add `--semantic` to list pairs of currently valid memories with the same topic, session and memory type, ranked by cosine similarity. The preview uses cached local model vectors, with `--semantic-model` available to select a model. It examines at most 500 recent memories and reports how many were excluded or lacked cached vectors. Semantic pairs are suggestions for review, and the command never merges them automatically.

Each run includes `task_reviews` counts for current reviewed observations. `stale` means no evidence remains fresh. `changed` means text or session diverged from the approval and takes precedence over staleness. At most 100 example IDs and reasons are logged. Investigate and resubmit with current evidence as needed. This check leaves approvals intact. Runtime-specific observations are excluded from duplicate suggestions and manual merges.

The first command previews duplicate groups and retention decisions. The second evaluates the policy at startup and hourly, and applies archive decisions for expired memories. Guardrails and constraints are excluded. Duplicate facts remain available for review. Erasure is always a recommendation in consolidation and requires a separate explicit operation. You can restore an archived fact with `memory_manage`, `op=archive`, `archived=false` and its ID.

To merge reviewed duplicates, run `cortexdb db-merge <duplicate-id> --keep <preferred-id> --db ./memory.db`. Review the selected facts and their history, then repeat with `--apply <preview-receipt>`. The merge writes a new version using the preferred text and links all of the selected versions to it. The original facts and commit history remain available for temporal queries and rollback. Guardrails, episodic facts, expired facts and archived facts are excluded from this workflow.

## Set local backup retention

```sh
cortexdb db-backup --db ./memory.db --keep 7 --max-age-ms 2592000000 --dry-run
cortexdb db-backup --db ./memory.db --keep 7 --max-age-ms 2592000000
```

The first command previews a new snapshot and the files that would be pruned. The second writes and validates the snapshot, flushes its file and (on Linux) publication directory, then applies the count and age limits. Other hosts use atomic same-filesystem publication; power-loss persistence is not guaranteed on all filesystems. This example keeps at most seven snapshots and removes backups older than 30 days while preserving the newly verified one. Future-dated backup names are retained separately (for example after a clock correction), and symbolic links, malformed dates and paths replaced since enumeration are not pruned. The count limit may be exceeded when such files are retained.

## Synchronize encrypted snapshots

Create an existing directory managed by your sync provider and keep the database and a separate snapshot key outside that directory.

```sh
cortexdb sync-init-key --dir ./shared-snapshots --key-file ./snapshot.key
cortexdb sync-export --db ./memory.db --dir ./shared-snapshots --key-file ./snapshot.key
cortexdb sync-restore <snapshot-name> --db ./restored.db --dir ./shared-snapshots --key-file ./snapshot.key
```

Export takes a consistent SQLite snapshot and publishes an immutable AES-256-GCM file. The sync provider receives the encrypted archive, including its public filename and file size. Transfer the snapshot key separately to the receiving device. If the source database also uses row or vector encryption, the restored database still needs its original database key.

Restore authenticates the archive and verifies the SQLite image before publishing the destination. Choose a new local database path. Keep each device’s live database outside the sync folder. Restoring a snapshot is explicit and does not merge divergent edits or synchronize individual writes.

To migrate local backups created by automatic rotation, run `cortexdb sync-migrate-backups --db ./memory.db --dir ./shared-snapshots --key-file ./snapshot.key --dry-run`. Run the same command without `--dry-run` to publish the encrypted archives. Migration leaves the source backups in place, carries their original timestamps and authenticates an existing archive before reporting it as already migrated. Each archive can be restored independently.

Run `cortexdb sync-watch --db ./memory.db --dir ./shared-snapshots --key-file ./snapshot.key` to publish an initial encrypted snapshot and new snapshots after committed fact or relationship changes. The interval defaults to one minute. Keep the command running for automatic publication. A restart publishes a new starting snapshot. Other devices still review and apply changes explicitly.

## Reconcile changes from two devices

Use an archive created by `sync-export` as the common starting point on both devices. After the other device creates its next archive, preview how it would merge into the current local database.

```sh
cortexdb sync-merge <base-snapshot> <remote-snapshot> --db ./memory.db --dir ./shared-snapshots --key-file ./snapshot.key
```

The report lists concurrent edits, policy changes, and deletion choices. A resolution JSON file maps each key to one of its allowed values. For a privacy erasure, choosing `"remote"` removes the memory from the merged copy and reserves its ID against later imports. Choosing `"local"` retains the local state. Review again with `--resolve ./choices.json`, then append `--apply <receipt> --out ./merged.db`. The receipt binds the reviewed inputs and choices. The original local database and older archives are separate copies and need their own retention and deletion handling.

This workflow requires the same project lineage and the keys needed to open the archives. It exchanges explicit snapshots. It does not synchronize individual writes in the background.

## Migrate a local Mem0 export

Use a local JSON array or a JSON object with a `results` array, and give the source a stable slug. Use a separate CortexDB project database for each owner.

```sh
cortexdb db-import ./mem0.json --format mem0 --source personal --user owner-id --db ./project.db --dry-run
cortexdb db-import ./mem0.json --format mem0 --source personal --user owner-id --db ./project.db
```

The converter screens memory text for sensitive data and imports it as ordinary inferred memory. Source IDs are mapped consistently for repeat imports. The recorded interval begins at the latest available source timestamp, or at import time for records without timestamps. Earlier versions, relationships and arbitrary source metadata are unavailable in this format. A mixed-owner export requires a user selection. [Mem0 result format](https://docs.mem0.ai/platform/quickstart)

## Persist the graph index and run searches in workers

Run `cortexdb db-graph-snapshot --db ./memory.db` to build or inspect the compressed adjacency for a database. Set `CORTEXDB_GRAPH_CACHE=1` on the service to reuse it between restarts. CortexDB checks the ordered topology and a checksum before opening the cached rows. Appending edges to an unchanged node order extends the cached index. During a running session, node additions, removals and reordering remap the cached rows if the existing edge sequence remains a prefix. This includes restoring links whose endpoints become visible again. Deleting or reordering edges, changing their endpoints or encountering a damaged snapshot triggers a rebuild from SQLite. Edge weights and temporal validity always come from the current corpus.

Set `CORTEXDB_SEARCH_WORKERS=1` for a read-only search worker in the compiled CLI. Values up to eight increase the shared process pool. Queries that use the active neural encoder stay on the existing model path. Workers read SQLite directly and each holds its own graph and lexical index, so start with one on large databases. Cancelling a worker search ends that read without interrupting an active database write.

Set `CORTEXDB_MEMORY_MODE=low` to use packed graph adjacency and lexical term counts. This mode loads only edges whose endpoints are in the searchable corpus and keeps a single transition plan. Archived records are still available through history and export. Use normal mode for neural embeddings. End-to-end memory and latency measurements need to use the target corpus.

## Encrypt the active SQLite database

Generate a 32-byte random file key outside the database and backup directories. The key generation command creates a new file and preserves any key at an existing path. Keep a separate protected copy of the key.

```sh
cortexdb db-file-key-init ./private/database-file.key
export CORTEXDB_FILE_KEY_FILE=./private/database-file.key
cortexdb db-file-encrypt ./encrypted-project.db --db ./project.db
cortexdb db-check --db ./encrypted-project.db
```

To create a fresh encrypted database, set the same variable and point CortexDB at a new database path. For an existing plaintext database, migration writes a new encrypted copy and preserves the source. After migration, use the encrypted path and make the file key available to every CortexDB process that opens it. A copy made with `db-backup` preserves whole-file encryption, including the key requirement. An encrypted backup takes a complete SQLite checkpoint before copying. If active writers or readers prevent the checkpoint, close those connections and retry.

To rotate only the whole-file key, generate a different key and run `cortexdb db-file-rotate ./rotated.db --db ./encrypted-project.db --new-key-file ./private/new-file.key` with the current key still configured. The original stays readable with the original key. The new database and future backups require the new file key. Existing row and vector keys remain independent.

This mode uses the optional SQLite3 Multiple Ciphers addon with its ChaCha20-Poly1305 page cipher. Field and vector-cache encryption can still be configured separately. Existing plaintext backups and intentionally exported JSON or Markdown need their own protection. [SQLite3 Multiple Ciphers](https://utelle.github.io/SQLite3MultipleCiphers/docs/ciphers/cipher_chacha20/)

## Audit erased write-receipt fingerprints (read-only)

Older CortexDB releases could remove a memory's content while retaining the
deterministic digest used to match an idempotency request. A low-entropy input
could then be guessed against that digest. To check one existing database or
backup without changing its records, run:

```sh
cortexdb db-privacy-check --db ./project.db
```

The path must be explicit. Whole-file-encrypted files require their usual
`CORTEXDB_FILE_KEY_FILE` setting. The audit takes a single read-only SQLite
snapshot, checks structural integrity and receipt provenance, then returns only
aggregate counts; it does not print memory IDs, request IDs, digest values,
contents, or paths.

| Status | Exit | Meaning |
| --- | ---: | --- |
| `no_legacy_digests_detected` | 0 | No known legacy erased-receipt digest shape detected in this file. |
| `review_required` | 2 | One or more structurally proven erasure tombstones still carry a 64-character lowercase hex digest candidate. |
| `not_applicable` | 0 | A structurally readable pre-idempotency schema legitimately has no write-receipt ledger. Counts are null. |
| `unavailable` | 1 | The file or key could not be read, structure/provenance failed, or a fingerprint has an unexpected shape. Counts that cannot be trusted are null. |

`legacyDigestReceipts` counts affected receipts, not unique facts:
`legacyAffectedIds` counts distinct tombstoned IDs. `scrubbedReceipts`
counts erased receipts already carrying the constant non-verifying marker.
`unexpectedFingerprintReceipts` is a count of anomalous values, never their
contents. An unexpected shape leaves the candidate remediation counts unknown.
A digest-shaped string is a conservative candidate; the audit cannot establish
its original input or authenticity.

If review is required on an active database, identify the already-erased ID
from your own authorized records, then explicitly repeat the existing confirmed
`memory_manage` erasure for that known ID. The response's
`receipt_fingerprints_scrubbed` count reports the logical change; rerun this
audit to check it. An old request key remains permanently reserved. Do not
infer which IDs to erase from the aggregate counts or apply a bulk deletion to
unrelated records. A retained legacy backup remains unchanged: assess its
retention separately and do not automatically modify or delete historical
copies.

This is a bounded receipt-fingerprint diagnostic, not a comprehensive privacy,
forensic-erasure, filesystem-remanence, or backup-inventory certificate.
`db-check` remains the independent structural check; a structurally healthy
database can still require privacy review. A malformed fingerprint or a
privacy-erased marker attached to a non-erased write is an integrity failure,
so such a file is refused by `db-backup`. A well-formed but altered digest
cannot be authenticated by a shape-only offline check. The audit does not migrate schemas,
scrub rows, rotate keys or delete files.

## Protect an existing vector cache

```sh
cortexdb db-seal-vectors --db ./memory.db
```

Use the database's existing `CORTEXDB_KEY_FILE` or `CORTEXDB_ENCRYPTION_KEY` if it already has encrypted data. The command reports the protected vector count. A normal writable startup with encryption configured performs the same upgrade once. Stop other connections before upgrading so CortexDB can rebuild SQLite pages and truncate the WAL. If a live reader blocks cleanup, close it and reopen with the same key to resume.

The operation protects cached vector bytes in the active SQLite database. Model names, dimensions, cache identifiers and other table metadata remain readable. Earlier copies in backups, filesystem snapshots or exported files need their own retention policy. An existing database can also retain plaintext fact text and FTS index entries from before encryption was enabled. [SQLite VACUUM](https://sqlite.org/lang_vacuum.html)

Stop database writers before key rotation. Run `cortexdb db-rotate-key --db ./memory.db --dry-run` to check the configured key and get counts for live facts, encrypted history and embeddings. The actual rotation reports the new key file. Configure that key for every process that reopens the database.

## Verify a local container build

```sh
docker build -t cortexdb:local .
bash scripts/smoke-container.sh cortexdb:local
```

The smoke test connects to MCP HTTP, then starts project-scoped REST and verifies an authenticated write and search. CI runs the same checks on Linux amd64 and arm64. A release-tag push runs these checks before npm and GHCR publication. Manual release workflow runs build and verify without publishing.

## Run the REST stability probe

```sh
npm run build:cli
node scripts/soak-rest.mjs --duration-seconds 604800 --interval-ms 1000 > soak.jsonl
```

The probe starts REST with a temporary SQLite database and repeatedly checks liveness, idempotent writes and search. Use `--scratch-dir` to select an existing directory for the temporary database. The probe emits hourly progress with peak process RSS and checks database integrity and fact count at shutdown. A completed run ends with a `passed` event. An interrupted run ends with `interrupted`; an unexpected gap between cycles fails the probe. Keep the JSON Lines report as the evidence for the duration that actually ran.

## Evaluate experience review and reuse

Run `node --import tsx scripts/evaluate-learning.ts` from the checkout. The script creates a temporary SQLite database, submits twelve labeled synthetic cases and compares retrieval before review, after review and after reopening. Ranks use paraphrases, with zero indicating absence from the top five. A decision mismatch, premature exposure, storage error or rank change on reopen fails the command. Retrieval quality is reported separately. This measures the review queue and retrieval, excluding extraction and downstream coding performance.

## Evaluate pooled Chinese retrieval

After preparing the T2 sample above, run `node --import tsx scripts/evaluate-t2-retrieval.ts t2-256.json /path/to/models dml results.json`. Use `cpu` for a separate CPU run. The service indexes the union of candidate texts once and alternates the order of Blended, Routed and experimental Chinese retrieval. The output includes the input hash, ranked document IDs, known positives, path execution and online latency. Only the original per-query candidates have judgments. Report this as known-positive recall on a pooled sample.

### Compare with local Qdrant

An optional fifth argument captures the actual embedding batches for offline comparison. Store the vector file in a private location outside the repository. It contains unencrypted vectors and the exporter requires a new filename. Use a fresh Python environment for the optional dependency.

```sh
python -m pip install qdrant-client==1.20.1
node --import tsx scripts/evaluate-t2-retrieval.ts t2-256.json /path/to/models dml cortex.json /private/t2-vectors.json
python scripts/compare-qdrant.py cortex.json /private/t2-vectors.json t2-256.json qdrant.json
```

Qdrant runs in memory via its Python local implementation with cosine distance. It receives the same document vectors and final query embedding for each query. The comparator checks dataset identity, question order, judgments and reported recall. It pairs queries for 10,000 bootstrap resamples with seed 42. The interval describes variation within this sample. The Qdrant timer excludes encoding, while CortexDB includes online query encoding. This comparison measures retrieval quality only. It does not benchmark the Qdrant server or a complete agent memory system.

On the first 256 questions, [CortexDB](benchmarks/results/2026-12-14/t2-paired.json.gz) achieved 38.78% (Blended) and 61.11% (Routed) known-positive Recall@10. [External baselines](benchmarks/results/2026-12-14/t2-fused.json.gz) reached 30.51% for dense cosine, 68.51% for BM25 and 49.45% for equal-weight reciprocal rank fusion. BM25 uses individual Chinese characters and adjacent pairs plus ASCII words, k1 1.2 and b 0.75. The comparator fuses the top 100 from each path with rank constant 60. Routed trails BM25 by 7.40 percentage points (paired 95% interval for Routed minus BM25, −10.92 to −3.98). No raw vectors are included.

### Experimental Chinese entity retrieval

Set `CORTEXDB_HAN_BM25=1` on the server and select Routed to try this path. Unset the variable to restore the previous route. The service option `hanBM25` overrides the environment. Current adaptive entity queries with adjacent Han characters can rank live scoped candidates by BM25 using individual characters and character pairs. The first floor(0.8 × topK) lexical positions are preserved, with remaining slots decided by fusion. The original path handles historical, explicit and low-memory requests, redirects, queries without matches and snapshots outside the index limits (20,000 nodes, 4 million UTF-16 units total, 262,144 per document, fewer than 500,000 unique terms). The first eligible request builds a snapshot index. Its memory and build cost are additional.

```sh
python scripts/prepare-t2.py ./T2Reranking holdout.json --holdout
node --import tsx scripts/evaluate-t2-retrieval.ts holdout.json /path/to/models dml live.json /private/held-vectors.json
node --import tsx scripts/evaluate-t2-retrieval.ts holdout.json /path/to/models dml replay.json --replay /private/held-vectors.json
python scripts/compare-qdrant.py replay.json /private/held-vectors.json holdout.json external.json
```

The next 256 query IDs in hash order are disjoint from the development sample. The [first live run](benchmarks/results/2026-12-14/held-paired.json.gz) hit the original one-million-character ceiling and used fallback. The revised index packs term counts and document ordinals. The [vector replay](benchmarks/results/2026-12-14/held-replay.json.gz) used the revised index for 254 queries. All 512 control rankings matched the live run. Replay latency excludes model inference. [Paired baselines](benchmarks/results/2026-12-14/held-fused.json.gz) use the same 4,251 documents.

| Method | Known-positive Recall@10 |
| --- | ---: |
| Dense cosine | 26.91% |
| BM25 | 67.87% |
| Dense plus BM25 RRF | 47.02% |
| Blended | 35.56% |
| Routed | 60.61% |
| Routed with Chinese BM25 | 68.11% |

The change from Routed was +7.50 percentage points (paired 95% interval +4.37 to +10.74). Against standalone BM25 the difference was +0.24 points (−0.90 to +1.36). These results do not establish superiority over BM25.

## Complete test assertions with local source retrieval

Use a checkout containing commit `386c0e16cc1648239e22cc5b53c1bab77c900728`. The following replay checks the fixed inputs, the top three source snippets in order, and each score against [recorded mask outputs](benchmarks/results/2026-12-14/mask.json.gz) and [recorded prefix outputs](benchmarks/results/2026-12-14/prefix.json.gz). Replay uses recorded model text, prompt counts and generation times. It measures retrieval again.

```sh
node --import tsx scripts/evaluate-code-completion.ts check-mask.json --replay docs/benchmarks/results/2026-12-14/mask.json.gz mask
node --import tsx scripts/evaluate-code-completion.ts check-prefix.json --replay docs/benchmarks/results/2026-12-14/prefix.json.gz prefix
```

For fresh inference, replace `--replay <archive>` with the paths to llama-completion and a Qwen2.5 Instruct GGUF. The reference run used llama.cpp b13171, Qwen2.5 0.5B Instruct Q4_K_M (SHA-256 `74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db`), temperature zero, seed 42, six threads and up to 32 output tokens. Every call starts a new process. Timing includes model loading.

Only TypeScript under src is indexed, in ten-line chunks capped at 700 characters plus the path. Each test file contributes its first eligible single-line assert.equal string value of five or more letters, underscores or hyphens. The prompt includes the test path and up to four preceding lines. Cases with a visible answer or an input longer than 900 characters are excluded. The query is identical across prompt formats. The mask prompt requires the exact bare value. Prefix completion scores the text up to the first closing quote and requires that quote. Generated code is never executed.

The prefix experiment followed a failed mask run where the model often echoed the placeholder. Both formats use the same 46 tasks. This measures literal completion on one repository. It does not measure autonomous bug fixing. The presence of a double-quoted answer in retrieved text alone does not establish relevance.

| Context | Mask correct | Prefix correct | Prefix prompt tokens, total | Quoted value present |
| --- | ---: | ---: | ---: | ---: |
| None | 0 | 1 | 5,400 | 0 |
| BM25 | 0 | 11 | 21,656 | 12 |
| Blended | 0 | 11 | 20,721 | 9 |
| Routed | 0 | 11 | 19,295 | 9 |

For the separate 510-query synthetic regression, [run one](benchmarks/results/2026-12-14/a60766c.json.gz) and [run two](benchmarks/results/2026-12-14/a60766c-direct.json.gz) used local MiniLM q8 on Windows with Node 26.13.1. Both recorded HEAD a60766c with a dirty working tree (benchmark script, documentation and Python bytecode outside retrieval code). Run `npm run benchmark -- --local-neural --compare-routed --output-dir data/benchmarks` after preparing the local model.

| Mode | Recall@10 | Guardrail Recall@10 | Stale leak | P95 ms, both runs |
| --- | ---: | ---: | ---: | ---: |
| Blended | 96.67% | 75.00% | 0% | 8.75 / 7.57 |
| Routed | 99.22% | 96.67% | 0% | 9.69 / 8.37 |

The synthetic queries informed development. Keep Blended as the compatibility default until independent workloads show consistent gains.

### Select fixes against real regression tests

Run from a complete checkout with dependencies installed, Git and tar. The replay uses [recorded selections](benchmarks/results/2026-12-14/fixes.json) and executes the eight before/after tests again.

```sh
node --import tsx scripts/evaluate-fix-selection.ts checks.json --replay docs/benchmarks/results/2026-12-14/fixes.json
node --import tsx scripts/evaluate-fix-selection.ts fresh.json /path/to/llama-completion /path/to/qwen.gguf
```

A temporary copy of revision `738bdb3` receives one earlier source file per case. A valid pair requires a failing assertion on the old version and a passing test on the repaired version. Cases cover concurrent SDK initialization, webhook redirects, retention policy parsing and archive guidance. The surrounding dependencies and tests stay fixed. This isolates individual file changes, not entire historical builds.

The local Qwen model sees two 19-line excerpts in both orders. Each condition supplies zero or up to four retrieved commit subjects from history up to the older version. Model output selects between the two measured versions and is never executed. With the same Q4_K_M model as above and a four-token output limit, every response was A. Each condition scored 4/8 and solved 0/4 across both orders. No reliable repair selection gain was observed.

## Replay code history and MemoryAgentBench

Run `node --import tsx scripts/evaluate-code-history.ts coding.json` in a full checkout. The default snapshot is `cc9c51e`. It walks non-merge commits in first-parent order, keeping changes to 1–10 TypeScript or Python files under src, app and sdk. Once ten paths have been seen, each new subject is queried against earlier subjects only. The last earlier change per touched path supplies a proxy relevance set. File overlap does not establish task success.

Use [MemoryAgentBench revision 7ea0669](https://huggingface.co/datasets/ai-hyz/MemoryAgentBench/tree/7ea066982b140a19337e17e60d45d4076e042faf/data) and Python 3.10+ with DuckDB. Save the three Parquet files locally using the split names below. Preparation checks each SHA-256. Keep the intermediate files outside the repository.

```sh
python scripts/prepare-mab.py /data/Accurate_Retrieval.parquet /data/ruler.json
python scripts/prepare-mab-tasks.py /data /data/tasks.json
node --import tsx scripts/evaluate-mab.ts /data/ruler.json /data/ruler-results.json
node --max-old-space-size=8192 --import tsx scripts/evaluate-mab.ts /data/tasks.json /data/tasks-results.json
```

The second command expects `Conflict_Resolution.parquet` and `Test_Time_Learning.parquet`. Each context has an independent database. RULER documents and numbered conflict facts are scored by normalized whole-phrase answer occurrence. Yes/no references are excluded. A hit may co-occur with an obsolete value, and matching a phrase does not demonstrate reasoning. For the five classification datasets, only the example text is indexed. The top result supplies a nearest-neighbor label, with top ten reported as an upper bound on label availability. The recommendation subset, model generation and official answer grading are outside these diagnostics.

## Replay persona, update and long conversation diagnostics

Download the named files into a separate local directory. The preparation scripts and HaluMem runner check the pinned SHA-256 values. Use Python 3.10+ with DuckDB and run the commands from the repository root. Keep the intermediate data private.

- [PersonaMem v1](https://huggingface.co/datasets/bowen-upenn/PersonaMem-v1/tree/a8076d5608c93ba2a28983cd78aa99b01a163ae7) uses `questions_32k.csv` and `shared_contexts_32k.jsonl`. Each prefix ends before the specified index. Only user messages enter the index. Score all four options by TF-IDF cosine against the question alone or the question plus the top ten retrieved messages. The IDF table comes from the available prefix in all conditions. Ties select the first option.
- [HaluMem Medium](https://huggingface.co/datasets/IAAR-Shanghai/HaluMem/tree/cb04336aa1b732d4b24f5186c552456b4099806e) uses `HaluMem-Medium.jsonl`. Each person gets an independent store. Replay annotated memory points as semantic facts in session order with a logical clock. Apply only exact references to active originals. Score source evidence IDs after each session. Missing links, inactive evidence and retired hits are counted separately. The Memory Boundary group measures the search verdict only. This does not measure automatic extraction or generated hallucinations.
- [BEAM](https://huggingface.co/datasets/Mohammadta/BEAM/tree/3205395e897e7318c7b094ef4e6047b9b82dbb03/data) uses `1M-00000-of-00001.parquet`. Index both roles for each conversation independently, excluding probes and reference answers. Flatten nested source IDs into sets and compute macro Recall@10 over queries with unambiguous evidence. Queries referencing repeated source IDs still run but do not contribute to recall. The dataset split name describes conversation scale, not a count of database rows.

```sh
python scripts/prepare-persona.py /data /data/persona.json
node --import tsx scripts/evaluate-persona.ts /data/persona.json /data/persona-results.json
node --import tsx scripts/evaluate-halumem.ts /data/HaluMem-Medium.jsonl /data/halumem-results.json
python scripts/prepare-beam.py /data/1M-00000-of-00001.parquet /data/beam.jsonl
node --max-old-space-size=8192 --import tsx scripts/evaluate-beam.ts /data/beam.jsonl /data/beam-results.json
```

### Context result limits

`max_tokens` budgets the compiled context. Routing, omission pages and transport formatting can increase the delivered size. Set `CORTEXDB_TOKENIZER_PATH` to the local tokenizer matching your model and pass `max_result_tokens` (TypeScript `maxResultTokens`) to cap successful responses. The server measures the serialized REST body or MCP tool result including escaped text. HTTP headers, JSON-RPC framing, client prompts and errors are outside this limit. Without a tokenizer the strict request fails. If the result exceeds the limit, reduce `omitted_limit` or `max_tokens` and retry. Mandatory rules are never removed to meet this limit.

### Project activity and commit receipts

Set `auditLog` in the tenancy file to a dedicated JSONL file outside the project stores. Inspector shows a short request identifier for matching attempts to outcomes, including candidate reviews and route feedback. When a handler returns a commit receipt, the returned event includes its ledger ID and hash. An idempotent retry can refer to an earlier commit. A returned event alone does not prove a new write. A started event without an outcome requires checking the ledger before retrying. Actor labels identify credentials, not OS accounts.

## Check facts across names and languages

For one conflict report, supply an explicit directory to MCP memory_manage or REST POST /v1/manage.

```json
{"op":"conflicts","entities":[{"id":"edge-1","aliases":["gateway","网关"]}]}
```

TypeScript accepts `client.manage("conflicts", { entities })` and Python accepts `client.conflicts(entities=entities)`. In Inspector, enter `edge-1, gateway, 网关` in the Conflicts panel and rescan. Use a separate line per entity. Up to 100 IDs with up to 32 aliases each are supported. The same normalized name on different IDs invalidates the report. Explicit mappings in a conflict request override saved mappings for that request. Send an empty list to ignore saved mappings for one scan. With a directory, unlisted names require an exact normalized match.

Use `entity_list` to fetch the project directory and its revision. Project administrators can submit `{"op":"entity_save","revision":0,"entities":[{"id":"edge-1","aliases":["gateway","网关"]}]}` on an empty project. For updates use the revision returned by the latest read. A stale revision fails, and saving an empty list clears the directory. Inspector offers preview, reload and a confirmed local save. Stored aliases exclude commas and line breaks. The directory is stored separately from memories, participates in text encryption and key rotation, and travels with full database backups. Transfer it separately for memory-only exports.

The parser handles a limited set of explicit Chinese configuration statements, including timeout, latency, port, version, replica count, capacity and status. For example, `网关超时为1000毫秒` agrees with `Gateway timeout is 1 second` using the directory above. Version components remain distinct even when their decimal interpretations agree. Review unparsed entries before drawing conclusions.

### Strict current-memory correction

Ordinary `memory_write` / REST `POST /v1/write` retains historical replacement branches. A successful write therefore does not prove that every ID in `replaces` was superseded. New receipts report each requested ID in `replacement_outcomes` as `superseded` (validity or record changed), `historical_link` (a version relation was added without closing the record), or `not_found` (no target was found). Historical receipts before this field was introduced remain readable without the field.

For an atomic correction of **current open memories**, specify `strict_replaces: true` with nonempty distinct predecessor IDs. Within the write transaction the service checks every predecessor and rejects the entire write if a target is absent, archived, already invalidated, future-dated, or already has bounded validity (including a scheduled successor). The new successor must be open, current, recorded now, begin strictly after every predecessor, and use a new ID. Existing guardrail and memory-type protections remain in force. A second correction racing for the same target fails instead of silently creating another competing current version. Reuse the same idempotency key only for the same request, including strict mode; changing strict mode changes the request fingerprint.

Redirect verification and rebuild use the original recorded target times when a modern service edge and continuous node ledger prove those coordinates. A later in-place target edit must not retime that event. A mismatched derived timestamp is a verification issue, and rebuild restores the proven event; damaged modern edge evidence causes a refusal rather than a guessed rewrite. Legacy or unlogged portability imports cannot prove an event timestamp from an absent ledger. A surviving existing redirect (including a direct-index caller's explicit time) is preserved in that case; if its historical branch was overwritten, rebuild or erasure reconciliation can only use the remaining target-clock convention. Do not interpret such a legacy fallback as independently verified original history.

Both TypeScript `write({content, replaces, strict_replaces: true, requestId})` and Python `write(content, replaces=ids, strict_replaces=True, request_id=key)` verify that the response names all requested predecessors as superseded. Use an updated CortexDB server. A missing or contradictory strict receipt is an **unknown outcome**, not proof that nothing was written: older servers can ignore an unfamiliar field, so inspect history and server version before attempting another write.

### Machine-actionable rejection receipts

New servers return optional, additive `error_info` in known refusal responses. REST retains its status and string `error`; MCP retains its `isError: true` flag and JSON text content (a matching `structuredContent` copy is also supplied). Example, for a stale strict correction:

```json
{
  "error": "strict_replaces old: predecessor already invalidated",
  "error_info": {
    "version": 1,
    "code": "strict_replacement_conflict",
    "outcome": "rejected",
    "recovery": "refresh_state"
  }
}
```

| V1 code | REST status | Suggested recovery |
|---|---:|---|
| `strict_replacement_conflict` | 409 | `refresh_state`: read current history before deciding whether to submit a **new** correction |
| `candidate_decision_conflict` | 409 | `refresh_state`: read the candidate's existing final decision |
| `write_request_key_conflict` | 400 | `inspect_request_key`: reconcile the original request/receipt; never generate a fresh key just to bypass the conflict |
| `invalid_write_request_id` | 400 | `correct_input`: correct the invalid key before submitting |
| `database_busy` | 503 | `bounded_backoff` applies if a write, link, feedback or mutating management operation never acquired the SQLite writer. Observe the REST `Retry-After` interval. Preserve the exact input and key for a keyed memory write. |
| `request_queue_full` | 503 | `bounded_backoff`: this queue refused before dispatch; caller may choose bounded waiting |
| `rate_limited` | 429 | `bounded_backoff`: REST's own limiter refused before dispatch; honor its interval |

For disk-backed REST and MCP mutations, only the initial lock attempt is repeated during the 15-second wait. A cancellation during that wait stops the pending write. Once the transaction begins, any unexpected error, including a failed commit or a lost connection, requires outcome verification. A raw SQLite message has no typed rejection guarantee. [Contention test and recovery](runtime-stability-probe.md)

For MCP, send an explicit cancellation if the client no longer wants the operation. A disconnected client may still have a committed result. See the [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

The SDKs expose `code`, `outcome`, `recovery`, and the recognized metadata as TypeScript `errorInfo` or Python `error_info`, while retaining existing error classes, messages and Python status. The explicit `rejected` outcome refers only to **this attempt**: e.g. an idempotency-key conflict does not imply the earlier key never committed. The recovery is advisory, never an automatic retry instruction. Only recognized, applicable V1 metadata from a trusted intended server is considered proof of rejection; a reverse proxy is not inherently authoritative. Raw TypeScript HTTP JSON-RPC messages and tool text payloads reject duplicate decoded object members (including escaped names), non-finite values and excessive nesting before being trusted. For a custom transport or the official local stdio framing library, the SDK receives an already-decoded outer object: duplicate wire fields lost by that parser cannot be reconstructed, so the outer parser is part of the transport trust boundary; tool text is still checked independently.

An old unstructured tool error, mismatched/unknown version, contradictory copies, transport failure, malformed reply, generic HTTP 4xx/5xx or request deadline has the conservative default `outcome: "unknown"`, `recovery: "verify_outcome"`. Unexpected storage failures do not get a rejection receipt. REST's rate-limit code does not imply that every intermediary 429 or MCP HTTP 429 is a pre-dispatch refusal. MCP HTTP non-success statuses outside tool dispatch remain transport errors in the TypeScript client. Verify state after ambiguous writes; use the exact saved idempotency key only for the same operation/database, and never automatically retry stale conflicts. Existing local validation may fail before any request; an unknown error outcome does not assert execution.
