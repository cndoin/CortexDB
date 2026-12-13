"""Evaluate Qdrant local cosine search with the T2 vectors captured by CortexDB."""
import hashlib
import re
from collections import Counter, defaultdict
import json
import math
import random
import sys
from importlib.metadata import version
from pathlib import Path
from statistics import fmean
from time import perf_counter

import numpy as np
from qdrant_client import QdrantClient, models


def terms(text):
    for word in re.findall(r"[\u3400-\u9fff]+|[a-z0-9]+", text.lower()):
        if word.isascii():
            yield word
        else:
            yield from word
            for i in range(len(word)-1):
                yield word[i:i+2]


def lexical_index(texts):
    postings = defaultdict(list)
    counts = [Counter(terms(text)) for text in texts]
    mean_length = fmean(c.total() for c in counts) or 1
    for i, count in enumerate(counts):
        norm = 1.2 * (0.25 + 0.75 * count.total() / mean_length)
        for term, tf in count.items():
            postings[term].append((i, 2.2 * tf / (tf + norm)))

    def search(query):
        scores = Counter()
        for term in sorted(set(terms(query))):
            hits = postings.get(term, ())
            idf = math.log((len(texts) + 1) / (len(hits) + .5))
            for i, weight in hits:
                scores[i] += weight * idf
        return [i for i, _ in scores.most_common(100)]
    return search


def fuse(*lists):
    scores = Counter()
    for ranking in lists:
        for rank, i in enumerate(ranking, 1):
            scores[i] += 1 / (60 + rank)
    return [i for i, _ in scores.most_common(10)]


def compare(report, vectors, data):
    for key in ("sha256", "model", "device"):
        if report[key] != vectors[key]:
            raise ValueError(f"Mismatch in {key}")
    queries = vectors["queries"]
    docs = np.array(vectors["corpus"], dtype=np.float32)
    if docs.ndim != 2 or len(docs) != report["documents"] or not np.isfinite(docs).all():
        raise ValueError("Invalid corpus")
    ids = [q["id"] for q in queries]
    if not ids or len(set(ids)) != len(ids):
        raise ValueError("Invalid question IDs")
    matrix = np.array([q["vector"] for q in queries], dtype=np.float32)
    if matrix.shape != (len(ids), docs.shape[1]) or not np.isfinite(matrix).all():
        raise ValueError("Invalid query vectors")
    universe = {f"doc-{i}" for i in range(len(docs))}
    paired = {}
    modes = ["blended", "routed"]
    if any(t["mode"] == "han" for t in report["trials"]):
        modes.append("han")
    for mode in modes:
        rows = [t for t in report["trials"] if t["mode"] == mode]
        if [t["id"] for t in rows] != ids:
            raise ValueError("Query order mismatch")
        for row in rows:
            positives, top = set(row["positives"]), set(row["top"])
            if not positives or not (positives | top) <= universe or len(top) > 10 or len(top) != len(row["top"]):
                raise ValueError("Invalid labels or ranking")
            if not math.isclose(len(top & positives) / len(positives), row["recall"]):
                raise ValueError("Reported recall disagrees with ranking")
        paired[mode] = rows
    if hashlib.sha256(data).hexdigest() != report["sha256"]:
        raise ValueError("T2 input mismatch")
    questions = json.loads(data)
    texts = list(dict.fromkeys(d["text"] for q in questions for d in q["documents"]))
    if len(texts) != len(docs) or [q["id"] for q in questions] != ids:
        raise ValueError("T2 alignment mismatch")
    search = lexical_index(texts)
    client = QdrantClient(":memory:")
    trials = []
    try:
        start = perf_counter()
        client.create_collection("t2", vectors_config=models.VectorParams(
            size=docs.shape[1], distance=models.Distance.COSINE))
        client.upsert("t2", points=models.Batch(ids=list(range(len(docs))), vectors=docs.tolist()))
        index_ms = (perf_counter() - start) * 1000
        for i, query in enumerate(queries):
            positives = set(paired["blended"][i]["positives"])
            if not positives or any(set(rows[i]["positives"]) != positives for rows in paired.values()):
                raise ValueError("Inconsistent judgments")
            start = perf_counter()
            points = client.query_points("t2", query=query["vector"], limit=100,
                                         with_payload=False, with_vectors=False).points
            ms = (perf_counter() - start) * 1000
            dense = [p.id for p in points]
            lexical = search(questions[i]["query"])
            top = [f"doc-{key}" for key in dense[:10]]
            rank = next((n for n, key in enumerate(top, 1) if key in positives), 0)
            extra = {}
            for name, ranking in (("bm25", lexical[:10]), ("rrf", fuse(dense, lexical))):
                keys = [f"doc-{key}" for key in ranking]
                extra[name] = dict(top=keys, recall=len(positives.intersection(keys))/len(positives))
            trials.append(dict(id=query["id"], top=top, rank=rank, search_ms=ms, **extra,
                               recall=len(positives.intersection(top)) / len(positives)))
    finally:
        client.close()
    deltas = {}
    for mode, rows in paired.items():
        for baseline in ("dense", "bm25", "rrf"):
            ref = trials if baseline == "dense" else [t[baseline] for t in trials]
            deltas[mode + "_minus_" + baseline] = interval(rows, ref)
    if "han" in paired:
        deltas["han_minus_routed"] = interval(paired["han"], paired["routed"])
    lexical = {name: fmean(t[name]["recall"] for t in trials) for name in ("bm25", "rrf")}
    summary = dict(queries=len(ids), known_recall_at_10=fmean(t["recall"] for t in trials),
                   lexical_and_fused_recall_at_10=lexical,
                   mrr_at_10=fmean(1/t["rank"] if t["rank"] else 0 for t in trials),
                   hit_at_1=fmean(t["rank"] == 1 for t in trials),
                   dense_top100_p95_ms=sorted(t["search_ms"] for t in trials)[math.ceil(.95*len(ids))-1],
                   index_ms=index_ms, deltas=deltas)
    return dict(client=version("qdrant-client"), numpy=np.__version__, summary=summary, trials=trials)


def interval(rows, trials):
    rng = random.Random(42)
    diff = [a["recall"] - b["recall"] for a, b in zip(rows, trials, strict=True)]
    samples = sorted(fmean(rng.choices(diff, k=len(diff))) for _ in range(10000))
    return dict(mean=fmean(diff), percentile_95=[samples[249], samples[9749]])


if __name__ == "__main__":
    source, vectors, sample, destination = map(Path, sys.argv[1:])
    report = json.loads(source.read_bytes())
    raw = vectors.read_bytes()
    result = compare(report, json.loads(raw), sample.read_bytes())
    result.update(input_sha256=report["sha256"], vector_sha256=hashlib.sha256(raw).hexdigest(),
                  cortex_sha256=hashlib.sha256(source.read_bytes()).hexdigest())
    destination.write_text(json.dumps(result, indent=2), encoding="utf8")
    print(result["summary"])
