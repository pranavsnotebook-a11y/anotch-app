"""Local OpenAI-compatible /v1/audio/transcriptions for Anotch.
Uses MLX Whisper (Apple Silicon GPU) so each ~5 s clip transcribes in well under a second.
Run with: ~/anotch-router/.venv/bin/python whisper_server.py   (listens on 127.0.0.1:8788)"""
import json, os, re, tempfile, threading, time
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import mlx_whisper

MODEL = os.environ.get("WHISPER_MODEL", "mlx-community/whisper-small.en-mlx")
LOCK = threading.Lock()
PROMPT = ("Interview. Sieva Networks, Matrack CRM, FOSSology, FIREVERSE, NASA Space Apps, MySQL, Node.js, "
          "Express, React, PHP, Twilio, Calendly, Cypress, pytest, pandas, AMMACHI Labs, Amrita, Kubernetes, API.")
# Phrases Whisper invents on silence/noise.
HALLUCINATIONS = re.compile(
    r"^(thank you\.?|thanks( for watching| for the line)?[.!]?|you\.?|bye\.?|\.+|"
    r"subtitles by.*|please subscribe.*|okay\.?)$", re.I)


def transcribe(path):
    return mlx_whisper.transcribe(
        path, path_or_hf_repo=MODEL, language="en", temperature=0.0, initial_prompt=PROMPT,
        condition_on_previous_text=False, no_speech_threshold=0.5,
        compression_ratio_threshold=2.2, logprob_threshold=-0.8)


def clean(result):
    keep = []
    for seg in result.get("segments", []):
        text = seg.get("text", "").strip()
        if not text:
            continue
        if seg.get("no_speech_prob", 0) > 0.55 and seg.get("avg_logprob", 0) < -0.6:
            continue
        if HALLUCINATIONS.match(text):
            continue
        if not re.search(r"[A-Za-z]", text) or re.search(r"[Ѐ-ӿ؀-ۿ一-鿿]", text):
            continue  # non-English noise
        keep.append(text)
    return " ".join(keep).strip()


print(f"loading {MODEL}…", flush=True)
with tempfile.NamedTemporaryFile(suffix=".wav") as warm:  # warm-up: downloads + compiles once
    import wave
    w = wave.open(warm.name, "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
    w.writeframes(b"\x00\x00" * 16000); w.close()
    transcribe(warm.name)
print("whisper ready on http://127.0.0.1:8788/v1", flush=True)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.send_json(200, {"ok": True, "model": MODEL})

    def do_POST(self):
        if not self.path.rstrip("/").endswith("/audio/transcriptions"):
            return self.send_json(404, {"error": {"message": "not found"}})
        raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        msg = BytesParser(policy=default).parsebytes(
            b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + raw)
        audio, name = None, "clip.webm"
        for part in msg.iter_parts():
            if part.get_param("name", header="content-disposition") == "file":
                audio = part.get_payload(decode=True)
                name = part.get_filename() or name
        if not audio:
            return self.send_json(400, {"error": {"message": "no audio file"}})
        with tempfile.NamedTemporaryFile(suffix=os.path.splitext(name)[1] or ".webm", delete=False) as f:
            f.write(audio)
            path = f.name
        try:
            t = time.time()
            with LOCK:
                text = clean(transcribe(path))
            print(f"{time.time() - t:.2f}s  {text[:90]}", flush=True)
            self.send_json(200, {"text": text})
        except Exception as e:
            self.send_json(500, {"error": {"message": f"whisper failed: {e}"}})
        finally:
            os.unlink(path)


ThreadingHTTPServer(("127.0.0.1", 8788), Handler).serve_forever()
