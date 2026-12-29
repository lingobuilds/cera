"""Score notes locally with multilingual MiniLM. Only content hashes and vectors are cached."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

os.umask(0o077)
root = Path(sys.argv[1])
db = sqlite3.connect(sys.argv[2], timeout=10)
db.execute("CREATE TABLE IF NOT EXISTS vectors (key BLOB PRIMARY KEY, vector BLOB NOT NULL)")
texts = json.load(sys.stdin)
keys = [hashlib.sha256(t.encode()).digest() for t in texts]
vectors = {}
missing = []
for key, text in dict(zip(keys, texts)).items():
    row = db.execute("SELECT vector FROM vectors WHERE key=?", (key,)).fetchone()
    if row and len(row[0]) == 384 * 4:
        vectors[key] = np.frombuffer(row[0], dtype=np.float32)
    else:
        missing.append((key, text))

if missing:
    tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=128)
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id("<pad>") or 0)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    model = ort.InferenceSession(str(root / "model_quantized.onnx"), opts, providers=["CPUExecutionProvider"])
    for start in range(0, len(missing), 24):
        batch = missing[start:start + 24]
        encoded = tokenizer.encode_batch([text for _, text in batch])
        ids = np.asarray([e.ids for e in encoded], dtype=np.int64)
        mask = np.asarray([e.attention_mask for e in encoded], dtype=np.int64)
        hidden = model.run(None, {"input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)})[0]
        pooled = (hidden * mask[..., None]).sum(axis=1)
        normalized = (pooled / np.maximum(np.linalg.norm(pooled, axis=1, keepdims=True), 1e-9)).astype(np.float32)
        with db:
            for (key, _), vector in zip(batch, normalized):
                vectors[key] = vector
                db.execute("INSERT OR IGNORE INTO vectors VALUES (?, ?)", (key, vector.tobytes()))
db.close()
print(json.dumps([float(vectors[keys[0]] @ vectors[key]) for key in keys[1:]], allow_nan=False))
