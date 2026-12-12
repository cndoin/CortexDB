"""Prepare MemoryAgentBench conflict and in-context classification diagnostics."""
import hashlib
import json
import re
import sys
from pathlib import Path

import duckdb

root, target = map(Path, sys.argv[1:])
hashes = {
    "Conflict_Resolution": "24d5c3f09ce0ce15625cb9f8a98f44f0d864ca6c94d7b4ad04eb697ca3a5ff45",
    "Test_Time_Learning": "5338753be48f925d03318eed66117286e3489025fabe050a547bd086cd7d79c0",
}
groups = []
for task, digest in hashes.items():
    path = root / (task + ".parquet")
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError("Unexpected revision of " + task)
    for context, questions, answers, meta in duckdb.execute(
        "SELECT context, questions, answers, metadata FROM read_parquet(?) ORDER BY length(context), metadata.source",
        [str(path)],
    ).fetchall():
        source = meta["source"]
        labels = None
        if source.startswith("factconsolidation_"):
            docs = [re.sub(r"^\d+\. ", "", line) for line in context.splitlines()[1:]]
        elif source.startswith("icl_"):
            parts = re.split(r"(?m)^label: (\d+)$", context)
            docs = [part.strip() for part in parts[:-1:2]]
            labels = parts[1::2]
            if parts[-1].strip() or len(labels) != len(docs):
                raise ValueError(source)
        else:
            continue
        if not docs or not all(docs):
            raise ValueError(source)
        queries = [{"id": f"{source}-{i}", "question": question, "answers": refs}
                   for i, (question, refs) in enumerate(zip(questions, answers, strict=True))]
        groups.append({"source": source, "documents": docs, "queries": queries, "labels": labels})
if len(groups) != 13 or sum(len(g["queries"]) for g in groups) != 1300:
    raise ValueError("Incomplete task sample")
target.write_text(json.dumps({"sha256": hashes, "groups": groups}), encoding="utf8")
