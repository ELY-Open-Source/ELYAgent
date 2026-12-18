import json
import os
import sqlite3
import subprocess
import sys
import tempfile


def enc_varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def enc_bytes(field, data):
    if isinstance(data, str):
        data = data.encode()
    return enc_varint((field << 3) | 2) + enc_varint(len(data)) + data


def make_agy_blob(req_model, model, label, enums):
    req = enc_bytes(28, req_model)
    gen = enc_bytes(19, model) + enc_bytes(21, label)
    for ev in enums:
        gen += enc_bytes(20, enc_bytes(1, "model_enum") + enc_bytes(2, ev))
    return enc_bytes(3, req) + enc_bytes(1, gen)


def write_agy_db(path, blob):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    db = sqlite3.connect(path)
    try:
        db.execute("pragma journal_mode=WAL")
        db.execute("create table gen_metadata (idx integer primary key, data blob)")
        db.execute("insert into gen_metadata values (0, ?)", (blob,))
        db.commit()
    finally:
        db.close()
    for suffix in ("-shm", "-wal"):
        side = path + suffix
        if os.path.exists(side):
            os.remove(side)


def run_check(root, *args):
    script = os.path.join(root, "scripts", "exp6-config.ps1")
    return subprocess.run(
        ["pwsh", "-NoProfile", "-File", script, *args],
        cwd=root,
        capture_output=True,
        text=True,
    )


def expect(proc, ok, label, needle=""):
    out = (proc.stdout + proc.stderr).strip()
    if (proc.returncode == 0) != ok:
        sys.exit(f"FAIL {label}: rc={proc.returncode}\n{out}")
    if needle and needle not in out:
        sys.exit(f"FAIL {label}: missing {needle!r}\n{out}")
    print(f"OK {label}")


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    tmp_root = os.path.join(root, ".tmp")
    os.makedirs(tmp_root, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="exp6-test-", dir=tmp_root) as work:
        rec = os.path.join(work, "rec#1")
        agy_base = os.path.join(rec, ".gemini", "antigravity-cli")
        os.makedirs(os.path.join(agy_base, "log"), exist_ok=True)
        with open(os.path.join(agy_base, "log", "acp-1.log"), "w", encoding="utf-8") as f:
            f.write("I1211 01:00:00.000000 1 config.go:1] Switching model in session agy-ok to: Gemini 4 Carbon (Low) (enum: MODEL_PLACEHOLDER_M438)\n")
            f.write("I1211 01:00:00.000000 1 config.go:1] Switching model in session agy-hi to: Gemini 4 Carbon (High) (enum: MODEL_PLACEHOLDER_M439)\n")
            f.write("I1211 01:00:00.000000 1 config.go:1] Switching model in session agy-dup to: Gemini 4 Carbon (Low) (enum: MODEL_PLACEHOLDER_M438)\n")
            f.write("I1211 01:00:00.000000 1 config.go:1] Switching model in session agy-two to: Gemini 4 Carbon (Low) (enum: MODEL_PLACEHOLDER_M438)\n")
            f.write("I1211 01:00:00.000000 1 config.go:1] Switching model in session agy-req to: Gemini 4 Carbon (Low) (enum: MODEL_PLACEHOLDER_M438)\n")
            f.write("I1211 01:00:00.000000 1 config.go:1] Switching model in session agy-live to: Gemini 4 Carbon (Low) (enum: MODEL_PLACEHOLDER_M438)\n")
        with open(os.path.join(agy_base, "log", "acp-2.log"), "w", encoding="utf-8") as f:
            f.write("I1211 01:01:00.000000 1 config.go:1] Switching model in session agy-two to: Gemini 4 Carbon (Low) (enum: MODEL_PLACEHOLDER_M438)\n")

        conv = os.path.join(agy_base, "conversations")
        write_agy_db(os.path.join(conv, "agy-ok.db"), make_agy_blob("gemini-4-carbon-low", "gemini-4-carbon", "Gemini 4 Carbon (Low)", ["MODEL_PLACEHOLDER_M438"]))
        write_agy_db(os.path.join(conv, "agy-hi.db"), make_agy_blob("gemini-4-carbon-high", "gemini-4-carbon", "Gemini 4 Carbon (High)", ["MODEL_PLACEHOLDER_M439"]))
        write_agy_db(os.path.join(conv, "agy-dup.db"), make_agy_blob("gemini-4-carbon-low", "gemini-4-carbon", "Gemini 4 Carbon (Low)", ["MODEL_PLACEHOLDER_M999", "MODEL_PLACEHOLDER_M438"]))
        write_agy_db(os.path.join(conv, "agy-two.db"), make_agy_blob("gemini-4-carbon-low", "gemini-4-carbon", "Gemini 4 Carbon (Low)", ["MODEL_PLACEHOLDER_M438"]))
        write_agy_db(os.path.join(conv, "agy-req.db"), make_agy_blob("gemini-4-carbon-high", "gemini-4-carbon", "Gemini 4 Carbon (Low)", ["MODEL_PLACEHOLDER_M438"]))
        write_agy_db(os.path.join(conv, "agy-live.db"), make_agy_blob("gemini-4-carbon-high", "gemini-4-carbon", "Gemini 4 Carbon (High)", ["MODEL_PLACEHOLDER_M439"]))

        before = sorted(os.listdir(conv))
        expect(run_check(root, "-Agent", "agy", "-Model", "gemini-4-carbon", "-Effort", "low", "-Session", "agy-ok", "-Records", rec), True, "agy valid with # path")
        after = sorted(os.listdir(conv))
        if before != after:
            sys.exit(f"FAIL agy side files created outside tmp: {before} -> {after}")
        print("OK agy no side files in source dir")

        expect(run_check(root, "-Agent", "agy", "-Model", "gemini-4-carbon", "-Effort", "low", "-Session", "agy-hi", "-Records", rec), False, "agy low vs high mismatch")
        expect(run_check(root, "-Agent", "agy", "-Model", "gemini-4-carbon", "-Effort", "low", "-Session", "agy-dup", "-Records", rec), False, "agy duplicate model_enum", "expected 1 model_enum, found 2")
        expect(run_check(root, "-Agent", "agy", "-Model", "gemini-4-carbon", "-Effort", "low", "-Session", "agy-two", "-Records", rec), False, "agy switches in two log files", "span 2 log files")
        expect(run_check(root, "-Agent", "agy", "-Model", "gemini-4-carbon", "-Effort", "low", "-Session", "agy-req", "-Records", rec), False, "agy label matches but request model differs", "generation 0 did not run")

        live = sqlite3.connect(os.path.join(conv, "agy-live.db"))
        try:
            live.execute("pragma journal_mode=WAL")
            live.execute("pragma wal_autocheckpoint=0")
            live.execute("update gen_metadata set data = ? where idx = 0", (make_agy_blob("gemini-4-carbon-low", "gemini-4-carbon", "Gemini 4 Carbon (Low)", ["MODEL_PLACEHOLDER_M438"]),))
            live.commit()
            if not os.path.getsize(os.path.join(conv, "agy-live.db-wal")):
                sys.exit("FAIL agy-live: the update is not in the WAL")
            expect(run_check(root, "-Agent", "agy", "-Model", "gemini-4-carbon", "-Effort", "low", "-Session", "agy-live", "-Records", rec), True, "agy reads a committed row still only in the WAL of an open writer")
            with open(os.path.join(conv, "agy-live.db-wal"), "rb") as f:
                stale = f.read()
        finally:
            live.close()
        with open(os.path.join(conv, "agy-live.db-wal"), "wb") as f:
            f.write(stale)
        before = sorted(os.listdir(conv))
        expect(run_check(root, "-Agent", "agy", "-Model", "gemini-4-carbon", "-Effort", "low", "-Session", "agy-live", "-Records", rec), True, "agy reads a WAL left without its -shm")
        if sorted(os.listdir(conv)) != before:
            sys.exit(f"FAIL agy stale WAL: source dir changed {before} -> {sorted(os.listdir(conv))}")
        print("OK agy stale WAL leaves the source dir as it was")

        codex_dir = os.path.join(rec, ".codex", "sessions", "2026")
        os.makedirs(codex_dir, exist_ok=True)
        def write_rollout(sid, turn_id):
            rows = [
                {"type": "turn_context", "payload": {"model": "gpt-6.1-terra", "effort": "low", **({"turn_id": turn_id} if turn_id is not None else {})}},
                {"type": "response_item", "payload": {"type": "configuration_update", "reasoning": {"effort": "low"}}},
                {"type": "response_item", "payload": {"type": "message", "role": "assistant", "status": "completed", "internal_chat_message_metadata_passthrough": {**({"turn_id": turn_id} if turn_id is not None else {})}}},
                {"type": "token_usage_record", "payload": {"usage": {"output_tokens": 5}, **({"turn_id": turn_id} if turn_id is not None else {})}},
                {"type": "event_msg", "payload": {"type": "task_complete", **({"turn_id": turn_id} if turn_id is not None else {})}},
            ]
            with open(os.path.join(codex_dir, f"rollout-1-{sid}.jsonl"), "w", encoding="utf-8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")

        write_rollout("codex-ok", "t1")
        write_rollout("codex-noid", None)
        expect(run_check(root, "-Agent", "codex", "-Model", "gpt-6.1-terra", "-Effort", "low", "-Session", "codex-ok", "-Records", rec), True, "codex valid")
        expect(run_check(root, "-Agent", "codex", "-Model", "gpt-6.1-terra", "-Effort", "low", "-Session", "codex-noid", "-Records", rec), False, "codex missing turn_id", "turn_context missing turn_id")
        expect(run_check(root, "-Agent", "codex", "-Model", "gpt-6-luna", "-Effort", "low", "-Session", "codex-ok", "-Records", rec), False, "codex model mismatch", "turn ran with another model or effort")
        expect(run_check(root, "-Agent", "codex", "-Model", "gpt-6.1-terra", "-Effort", "low", "-Session", "*", "-Records", rec), False, "wildcard session rejected", "invalid session id")

        claude_dir = os.path.join(rec, ".claude", "projects", "p1")
        os.makedirs(claude_dir, exist_ok=True)
        with open(os.path.join(claude_dir, "claude-ok.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps({"type": "api-request", "params": {"model": "claude-sonnet-5", "output_config": {"effort": "high"}}}) + "\n")
            f.write(json.dumps({"type": "assistant", "message": {"model": "claude-sonnet-5"}}) + "\n")
        expect(run_check(root, "-Agent", "claude", "-Model", "claude-sonnet-5", "-Effort", "high", "-Session", "claude-ok", "-Records", rec), True, "claude valid")
        expect(run_check(root, "-Agent", "claude", "-Model", "claude-opus-5", "-Effort", "high", "-Session", "claude-ok", "-Records", rec), False, "claude model mismatch")


if __name__ == "__main__":
    main()
