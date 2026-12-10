# ADR: bulk document import, and two tests that verified nothing

## Status

Accepted. Module 10's "batch document import" item, exposed as `memory_manage op=import-docs`.

## Why

Module 10 opens with the real problem: *"CortexDB currently depends on an agent choosing to call a tool to write memories."* The
way out is not a smarter agent — it is letting a user point at the documents they already have. A repository's `docs/`, a folder
of meeting notes, a changelog: those are the project's real memory and nobody is going to retype them.

Measured against this repository's own `docs/`: **30 files read, 391 candidates extracted.**

## Candidates, not facts

The same asymmetry as `op=capture` and `op=import-git`. Extraction produces `CapturedCandidate`s with a confidence and the
pattern that matched; promotion stays a separate evidenced act. A bulk import that wrote facts would turn a directory of stale
READMEs into beliefs holding the same standing as something the user said.

Each candidate is prefixed with its source file — `docs/decisions/archiving.md: …` — for the same reason the git import prefixes
the sha: a reviewer must be able to open the source, and promotion must be able to cite it.

## Containment

| rule | why |
|---|---|
| **symlinks are not followed** | a symlinked directory can point anywhere, turning "import my docs" into "read the whole filesystem" |
| **dependency directories are skipped** | otherwise `node_modules` alone is thousands of files the user never meant |
| **depth capped at 32** | a deep tree would recurse until the stack gives out, and a stack overflow inside an import reports nothing useful |
| **size cap reports the skip** | a silent truncation looks like the file was small |
| **NUL bytes mean binary** | `readFileSync(…, "utf8")` does not throw on binary; it returns replacement characters that then look like content |

## Two tests that verified nothing

Both were found by breaking the code and watching the tests stay green. This is the part worth recording, because a test that
cannot fail is worse than no test — it reads as coverage.

### 1. The symlink test never ran

It called `return` when `symlinkSync` threw, and on Windows without the privilege **it always throws `EPERM`**. Measured:

```
symlink FAILED: EPERM: operation not permitted
```

So the guard was never exercised. Replaced with a test that asserts the *outcome* the guard exists for — every listed path is
under the directory the caller named — which runs everywhere.

### 2. The fence test passed with or without stripping

The first version used `archive: archived=1 skipped=[]` as the fenced content. The extractor's own length filter already drops
that line, so the candidate never appeared either way. Measured: **one candidate, the prose, with or without `stripFencedCode`**.

A realistic code block contains sentence-length comments, and **those are extracted**. Measured without stripping:

```
2 candidates:
  "```ts\n// The retry limit is 5 because the upstream throttles aggressiv"
  "The timeout is 28571 milliseconds because the proxy buffers."
```

The fence marker itself leaked into the text. After the test was rewritten with that block, removing `stripFencedCode` **fails
it**, which is the only evidence that the guard does anything.

## Fence stripping

`stripFencedCode` removes ``` and ~~~ blocks, matching on the same character and requiring the closing fence to be **at least as
long** as the opening one, so a four-backtick block containing a three-backtick block is not closed by the inner fence. An
unclosed fence consumes the rest of the file — the correct reading of malformed Markdown and the safe one.

Indented code blocks are **not** stripped: a four-space indent is also how nested lists are written, and guessing wrong would
delete real content.

## Sensitive-information filtering

Every candidate passes `screenForStorage`, the same screener the write path and the git import use. A document is as likely to
contain a credential as a commit message is, and this path hands the text to a caller who reads it and may store it.

## Measured against `docs/`

```
files listed: 30, skipped: 0
read: 30, candidates: 391
every candidate names its file: true
```

391 candidates from 30 documents is a lot, and it is the honest number rather than a tuned one — and it is the argument for
candidates over facts, at the same ratio as the git import's 216 from 20 commits.

## Not done

- **PDF, DOCX, HTML** — only text formats are read. A binary format would need a parser per type, and the extension list is
  explicit about what it accepts.
- **Incremental cursor / file watching** — every call re-reads. Module 10 lists "incremental file watching" separately and it
  remains unimplemented.
- **Language coverage** — the extractor handles common Chinese and mixed-language technical statements alongside English.
  Corpus-wide extraction accuracy and broader language coverage remain to be measured.
