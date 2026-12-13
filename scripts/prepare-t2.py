"""Prepare a reproducible Chinese reranking sample from local T2Reranking files."""

import argparse
import json
from pathlib import Path

import duckdb


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path, help="T2Reranking dataset directory")
    parser.add_argument("output", type=Path)
    parser.add_argument("--holdout", action="store_true", help="Next 256 IDs in hash order")
    args = parser.parse_args()
    files = [args.root / split / "dev-00000-of-00001.parquet"
             for split in ("queries", "data", "corpus")]
    rows = duckdb.execute("""
        WITH sampled AS (
            SELECT _id, text FROM read_parquet(?) ORDER BY sha256(_id) LIMIT 256 OFFSET ?
        )
        SELECT q._id, q.text, c.text, d.score
        FROM sampled q JOIN read_parquet(?) d ON q._id = d."query-id"
        JOIN read_parquet(?) c ON c._id = d."corpus-id"
        ORDER BY q._id, sha256(d."corpus-id")
    """, [str(files[0]), 256 if args.holdout else 0, str(files[1]), str(files[2])]).fetchall()
    groups = {}
    for key, query, text, score in rows:
        group = groups.setdefault(key, {"id": key, "query": query, "documents": []})
        group["documents"].append({"text": text, "score": score})
    if len(groups) != 256 or (not args.holdout and len(rows) != 4178):
        raise ValueError("Unexpected T2Reranking sample size. Check the dataset revision.")
    args.output.write_text(json.dumps(list(groups.values()), ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
