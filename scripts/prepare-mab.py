"""Extract both RULER contexts from MemoryAgentBench Accurate_Retrieval."""
import hashlib
import json
import re
import sys
from pathlib import Path

import duckdb

source, target = map(Path, sys.argv[1:])
digest = hashlib.sha256(source.read_bytes()).hexdigest()
if digest != "56c3cd80fb6731a3e53cd1a6be3148f54df60ff2d290ee50e28f8acebf9655c1":
    raise ValueError("Expected Accurate_Retrieval at 7ea0669")
groups = []
for context, questions, answers, meta in duckdb.execute("""
    SELECT context, questions, answers, metadata FROM read_parquet(?)
    WHERE metadata.source LIKE 'ruler_%' ORDER BY metadata.source
""", [str(source)]).fetchall():
    prefix, *docs = re.split(r"(?m)^Document [0-9]+:\n", context)
    if prefix.strip() or not docs or not all(d.strip() for d in docs):
        raise ValueError("Unexpected document layout")
    queries = [{"id": key, "question": question, "answers": sorted(set(refs))}
               for key, question, refs in zip(meta["qa_pair_ids"], questions, answers, strict=True)]
    groups.append({"source": meta["source"], "documents": docs, "queries": queries})
if len(groups) != 2 or any(len(g["queries"]) != 100 for g in groups):
    raise ValueError("Expected two RULER groups with 100 questions each")
target.write_text(json.dumps({"sha256": digest, "groups": groups}), encoding="utf8")
