"""The benchmark's fixed reader, Qwen3.5-9B, served the way its model card describes.

vLLM, the released weights at full precision, thinking on by default, and an OpenAI-compatible
address that the official harness calls. It runs on Modal, on two GPUs while a run sends many
requests, and stops by itself after one idle minute, so it costs compute only while a run is
answering.

Deploy with the workflow "LongMemEval-V2 reader". The key the harness sends is the Modal secret
`lme-v2-reader-key`, which that workflow writes.
"""
import os
import subprocess
import threading

import modal

MODEL = "Qwen/Qwen3.5-9B"
# The weights as they stood when this file was written, so every run reads with the same model.
REVISION = "c202236235762e1c871ad0ccb60c8ee5ba337b9a"

image = (
    modal.Image.from_registry("nvidia/cuda:12.8.0-devel-ubuntu22.04", add_python="3.12")
    .entrypoint([])
    .uv_pip_install(
        "vllm",
        "huggingface_hub==2.9.0",
        extra_options="--exclude-newer 2027-01-01T05:00:00Z",
    )
)
app = modal.App("lme-v2-reader")
weights = modal.Volume.from_name("lme-v2-reader-weights", create_if_missing=True)


@app.function(
    image=image,
    gpu="L40S",
    # One run sends 32 requests at once. One GPU writes about 450 tokens a second, however many wait, so
    # two halve the time at the same cost. Two at most, so a mistake cannot multiply the compute used.
    max_containers=2,
    scaledown_window=60,
    # As long as run.py waits for one answer.
    timeout=80 * 60,
    volumes={"/root/.cache/huggingface": weights},
    secrets=[modal.Secret.from_name("lme-v2-reader-key")],
)
@modal.concurrent(max_inputs=64, target_inputs=16)
@modal.web_server(port=8000, startup_timeout=20 * 60)
def serve():
    # vLLM reads the key from VLLM_API_KEY, which the secret provides.
    server = subprocess.Popen([
        "vllm", "serve", MODEL, "--revision", REVISION, "--served-model-name", MODEL,
        "--host", "0.0.0.0", "--port", "8000",
        # The longest prompt here is about 30,000 tokens and an answer at most 20,000.
        "--max-model-len", "65536",
        "--reasoning-parser", "qwen3",
    ])
    # Without its server a container would go on and answer with errors. End it, so that a fresh one starts.
    threading.Thread(target=lambda: os._exit(server.wait() or 1), daemon=True).start()
