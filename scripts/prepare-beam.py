"""Convert pinned BEAM 1M chats to one independent retrieval corpus per row."""
import ast
from collections import Counter
import hashlib
import json
import sys
from pathlib import Path

import duckdb


def ids(value):
    if isinstance(value, dict):
        value = list(value.values())
    if isinstance(value, list):
        for child in value:
            yield from ids(child)
    elif isinstance(value, int) or isinstance(value, str) and value.isdecimal():
        yield str(value)
    elif value is not None:
        raise ValueError(f"Unexpected chat reference {value!r}")


source, output = map(Path, sys.argv[1:])
digest = hashlib.sha256(source.read_bytes()).hexdigest()
if digest != "41b5acbbb55a586b1305514ef9d9fb03365d9b3331b598a1c2dd7603d93ef533":
    raise ValueError("Expected BEAM 1M revision 3205395")
cursor = duckdb.execute("SELECT conversation_id, chat, probing_questions FROM read_parquet(?)", [str(source)])
with output.open("w", encoding="utf8") as stream:
    while row := cursor.fetchone():
        key, chat, probes = row
        rows = [{"id": str(m["id"]), "content": m["content"], "session_id": str(i)}
                for i, session in enumerate(chat) for m in session]
        counts = Counter(m["id"] for m in rows)
        known = set(counts)
        for i, m in enumerate(rows):
            if counts[m["id"]] > 1:
                m["id"] = f"ambiguous-{i}"
        questions = []
        for kind, items in ast.literal_eval(probes).items():
            for index, item in enumerate(items):
                expected = set(ids(item.get("source_chat_ids")))
                if expected - known:
                    raise ValueError("Out-of-range reference")
                questions.append({"id": f"{key}-{kind}-{index}", "type": kind,
                                  "ambiguous": any(counts[k] > 1 for k in expected),
                                  "text": item["question"], "expected": sorted(expected)})
        stream.write(json.dumps({"sha256": digest, "key": key, "rows": rows, "questions": questions}) + "\n")
