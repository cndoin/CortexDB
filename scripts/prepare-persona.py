"""Prepare PersonaMem-v1 32K with strictly prefix-limited histories."""
import ast
import csv
import hashlib
import json
import sys
from pathlib import Path

root, output = map(Path, sys.argv[1:])
hashes = {
    "questions_32k.csv": "cccd34cf53e0bc4d9536c04cff5ca045156d9a4e227e83327112482840bbc93c",
    "shared_contexts_32k.jsonl": "217247ebfec9e8442fc53570c795ab69f21aad08745f7de78d9beab51b122d4a",
}
for name, digest in hashes.items():
    if hashlib.sha256((root / name).read_bytes()).hexdigest() != digest:
        raise ValueError("Unexpected revision of " + name)
groups = {}
with (root / "shared_contexts_32k.jsonl").open(encoding="utf8") as stream:
    for line in stream:
        for key, messages in json.loads(line).items():
            groups[key] = {"messages": messages, "queries": []}
with (root / "questions_32k.csv").open(encoding="utf8", newline="") as stream:
    for row in csv.DictReader(stream):
        options = ast.literal_eval(row["all_options"])
        group = groups[row["shared_context_id"]]
        end = int(row["end_index_in_shared_context"])
        if not 0 < end <= len(group["messages"]):
            raise ValueError("Invalid prefix length")
        group["queries"].append({
            "end": end, "text": row["user_question_or_message"], "id": row["question_id"],
            "type": row["question_type"], "options": [o[3:].strip() for o in options],
            "target": [o[:3] for o in options].index(row["correct_answer"]),
        })
output.write_text(json.dumps({"hashes": hashes, "groups": list(groups.values())}), encoding="utf8")
