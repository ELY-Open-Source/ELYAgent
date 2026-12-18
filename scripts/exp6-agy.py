import hashlib
import os
import shutil
import sqlite3
import sys
import tempfile


def varint(b, i):
    r = s = 0
    while True:
        x = b[i]
        i += 1
        r |= (x & 0x7F) << s
        s += 7
        if x < 0x80:
            return r, i


def fields(b):
    i, out = 0, []
    while i < len(b):
        key, i = varint(b, i)
        f, w = key >> 3, key & 7
        if w == 0:
            v, i = varint(b, i)
        elif w == 1:
            v, i = b[i:i + 8], i + 8
        elif w == 5:
            v, i = b[i:i + 4], i + 4
        elif w == 2:
            n, i = varint(b, i)
            v, i = b[i:i + n], i + n
        else:
            raise ValueError(f"wire type {w}")
        out.append((f, v))
    if i != len(b):
        raise ValueError("truncated message")
    return out


def one(b, field, what):
    found = [v for f, v in fields(b) if f == field]
    if len(found) != 1:
        sys.exit(f"expected 1 {what} (field {field}), found {len(found)}")
    return found[0]


def digest(path):
    try:
        with open(path, "rb") as f:
            return hashlib.sha256(f.read()).digest()
    except FileNotFoundError:
        return None


def snapshot(src, dst):
    """Copies the database and its WAL; the copy counts only when both files read the same before, during and after it."""
    for attempt in range(1, 6):
        before = digest(src), digest(src + "-wal")
        try:
            shutil.copyfile(src, dst)
            if before[1] is None:
                if os.path.exists(dst + "-wal"):
                    os.remove(dst + "-wal")
            else:
                shutil.copyfile(src + "-wal", dst + "-wal")
        except FileNotFoundError as e:
            print(f"copy {attempt}: {e.filename} vanished; copying again", file=sys.stderr)
            continue
        if (digest(src), digest(src + "-wal")) == before == (digest(dst), digest(dst + "-wal")):
            return
        print(f"copy {attempt}: {src} changed while it was copied; copying again", file=sys.stderr)
    sys.exit(f"{src} kept changing during 5 copies; run again")


if len(sys.argv) != 2:
    sys.exit("usage: exp6-agy.py <source-db>")
src = sys.argv[1]
if not os.path.isfile(src):
    sys.exit(f"db not found: {src}")
repo_tmp = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".tmp")
os.makedirs(repo_tmp, exist_ok=True)
with tempfile.TemporaryDirectory(prefix="exp6-agy-", dir=repo_tmp) as work:
    dst = os.path.join(work, "conversation.db")
    snapshot(src, dst)
    db = sqlite3.connect(dst)
    try:
        rows = db.execute("select idx, data from gen_metadata").fetchall()
    finally:
        db.close()
if not rows:
    sys.exit("no gen_metadata rows")
for idx, data in rows:
    request, generation = one(data, 3, "request"), one(data, 1, "generation")
    enums = [one(e, 2, "value").decode() for f, e in fields(generation) if f == 20 and one(e, 1, "key").decode() == "model_enum"]
    if len(enums) != 1:
        sys.exit(f"row {idx}: expected 1 model_enum, found {len(enums)}")
    print(idx, one(request, 28, "request model").decode(), one(generation, 19, "model").decode(), enums[0], one(generation, 21, "label").decode(), sep="\t")
