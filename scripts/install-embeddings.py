"""Optional local CPU model for Cera. Only installation uses the network."""
from pathlib import Path
import hashlib
import os
import subprocess
import sys
import urllib.request
import venv

os.umask(0o077)
root = Path(os.getenv("CERA_MODEL_DIR") or Path.home() / ".cache" / "cera" / "minilm")
root.mkdir(parents=True, exist_ok=True)
url = "https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/resolve/2c4055b12046f11709e9df2c122e59ffbdc2f900/"
for name, digest in [
    ("onnx/model_quantized.onnx", "66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc"),
    ("tokenizer.json", "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441"),
]:
    dest = root / Path(name).name
    if dest.exists() and hashlib.sha256(dest.read_bytes()).hexdigest() == digest:
        continue
    print("Fetching", name, flush=True)
    with urllib.request.urlopen(url + name, timeout=90) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != digest:
        sys.exit("Model checksum mismatch: " + name)
    dest.write_bytes(data)

env = root / "env"
venv.create(env, with_pip=True)
python = env / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
subprocess.run([python, "-m", "pip", "install", "--only-binary=:all:", "--require-hashes",
                "-r", str(Path(__file__).with_name("minilm.lock"))], check=True)
print("Installed MiniLM in", root)
