# Local router for Anotch

An OpenAI-compatible endpoint on `http://127.0.0.1:8787/v1` that Anotch uses as its AI provider.

- **Answers** go to Gemini or to the local Claude Code CLI (`claude -p`, uses your Claude login). Switch with `anotch-mode gemini | claude | auto | status`.
- **Transcription** (`/audio/transcriptions`) goes to a local MLX Whisper server on port 8788 (`whisper-small.en`, ~1 s per clip on Apple Silicon).
- **Gemini key** is read from `~/anotch-router/gemini.key` (not in this repo).

## Run
```
mkdir -p ~/anotch-router && cp -R . ~/anotch-router/ && cd ~/anotch-router
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python mlx-whisper
nohup node router.mjs > router.log 2>&1 &
HF_HUB_OFFLINE=1 nohup .venv/bin/python whisper_server.py > whisper.log 2>&1 &   # drop HF_HUB_OFFLINE on first run
(cd test-page && python3 -m http.server 5190 --bind 127.0.0.1) &                 # practice page
```
In Anotch Settings: API base URL `http://127.0.0.1:8787/v1`, chat model `router`, transcription model `whisper-local`, audio base URL empty.
