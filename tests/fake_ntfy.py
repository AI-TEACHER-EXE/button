#!/usr/bin/env python3
# ======================================================================
# 偽の ntfy サーバー（テスト用・Python 標準ライブラリのみ）
# ======================================================================
#
# 本物の ntfy と同じ形で動くところ：
#   POST /{topic}                 本文をメッセージとして記録し、購読者に流す
#   GET  /{topic}/sse[?since=…]   SSE（open / message / keepalive）
#   CORS ヘッダー（Access-Control-Allow-Origin: *）
#
# テストから操作するところ（/_ctl/…、本文は JSON）：
#   POST /_ctl/publish   {"topic": "...", "message": "..."}   返事を流す
#   GET  /_ctl/posts?topic=...                                 記録した POST の一覧
#   GET  /_ctl/attempts?topic=...                              失敗させたものも含むすべての POST
#   GET  /_ctl/subscribers?topic=...                           SSE の接続数
#   POST /_ctl/fail      {"count": 3, "status": 500, "retry_after": "2"}
#                        次の count 回の POST を失敗させる（status 0 なら接続を切る）
#                        失敗させた POST は記録しない
#   POST /_ctl/drop_sse  SSE の接続をすべて切る
#   POST /_ctl/reset     記録と失敗の設定を消す
#
# 起動：python3 tests/fake_ntfy.py [--port 0]
#   起動すると1行目に「PORT <番号>」を出す。

import argparse
import json
import queue
import random
import string
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

KEEPALIVE_SEC = 5


# ======================================================================
# 状態
# ======================================================================
class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.reset()

    def reset(self):
        with getattr(self, "lock", threading.Lock()):
            self.posts = []          # 成功した POST {"topic", "body", "time"}
            self.attempts = []       # 失敗させたものも含むすべての POST {"topic", "body", "status"}
            self.messages = {}       # topic -> [message]
            self.subs = {}           # topic -> [Queue]
            self.fail_count = 0
            self.fail_status = 500
            self.fail_retry_after = None
            self.drop_gen = 0

    def new_message(self, topic, text):
        msg = {
            "id": "".join(random.choice(string.ascii_letters + string.digits) for _ in range(12)),
            "time": int(time.time()),
            "event": "message",
            "topic": topic,
            "message": text,
        }
        with self.lock:
            self.messages.setdefault(topic, []).append(msg)
            subs = list(self.subs.get(topic, []))
        for q in subs:
            q.put(msg)
        return msg


STATE = State()


# ======================================================================
# HTTP の処理
# ======================================================================
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 静かにする
        pass

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, PUT, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Expose-Headers", "Retry-After")

    def send_json(self, code, obj, extra=None):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        parts = [p for p in u.path.split("/") if p]
        if parts[:1] == ["_ctl"]:
            topic = (q.get("topic") or [""])[0]
            if parts[1:] == ["posts"]:
                with STATE.lock:
                    posts = [p for p in STATE.posts if not topic or p["topic"] == topic]
                return self.send_json(200, posts)
            if parts[1:] == ["attempts"]:
                with STATE.lock:
                    att = [p for p in STATE.attempts if not topic or p["topic"] == topic]
                return self.send_json(200, att)
            if parts[1:] == ["subscribers"]:
                with STATE.lock:
                    n = len(STATE.subs.get(topic, []))
                return self.send_json(200, {"count": n})
            return self.send_json(404, {"error": "not found"})
        if len(parts) == 2 and parts[1] == "sse":
            return self.sse(parts[0], (q.get("since") or [None])[0])
        return self.send_json(404, {"error": "not found"})

    def do_POST(self):
        u = urlparse(self.path)
        parts = [p for p in u.path.split("/") if p]
        body = self.read_body()
        if parts[:1] == ["_ctl"]:
            return self.control(parts[1:], json.loads(body or b"{}"))
        if len(parts) != 1:
            return self.send_json(404, {"error": "not found"})

        with STATE.lock:
            fail = STATE.fail_count > 0
            STATE.attempts.append({"topic": parts[0], "body": body.decode("utf-8", "replace"),
                                   "status": STATE.fail_status if fail else 200})
            if fail:
                STATE.fail_count -= 1
                status, ra = STATE.fail_status, STATE.fail_retry_after
        if fail:
            if status == 0:  # ネットワークエラーのまねをする
                self.close_connection = True
                try:
                    self.connection.shutdown(2)
                except OSError:
                    pass
                return
            return self.send_json(status, {"error": "fake failure"},
                                  {"Retry-After": str(ra)} if ra is not None else None)

        topic = parts[0]
        text = body.decode("utf-8")
        with STATE.lock:
            STATE.posts.append({"topic": topic, "body": text, "time": time.time()})
        msg = STATE.new_message(topic, text)
        return self.send_json(200, msg)

    # ------------------------------------------------------------------
    def control(self, cmd, data):
        if cmd == ["publish"]:
            msg = STATE.new_message(data["topic"], data["message"])
            return self.send_json(200, msg)
        if cmd == ["fail"]:
            with STATE.lock:
                STATE.fail_count = int(data.get("count", 1))
                STATE.fail_status = int(data.get("status", 500))
                STATE.fail_retry_after = data.get("retry_after")
            return self.send_json(200, {"ok": True})
        if cmd == ["drop_sse"]:
            with STATE.lock:
                STATE.drop_gen += 1
                subs = [q for qs in STATE.subs.values() for q in qs]
            for q in subs:
                q.put(None)
            return self.send_json(200, {"ok": True})
        if cmd == ["reset"]:
            with STATE.lock:
                subs = [q for qs in STATE.subs.values() for q in qs]
            STATE.reset()
            for q in subs:
                q.put(None)
            return self.send_json(200, {"ok": True})
        return self.send_json(404, {"error": "not found"})

    # ------------------------------------------------------------------
    def sse_write(self, event, obj):
        chunk = ""
        if event:
            chunk += "event: " + event + "\n"
        chunk += "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"
        self.wfile.write(chunk.encode("utf-8"))
        self.wfile.flush()

    def sse(self, topic, since):
        q = queue.Queue()
        with STATE.lock:
            STATE.subs.setdefault(topic, []).append(q)
            old = list(STATE.messages.get(topic, []))
        self.send_response(200)
        self.cors()
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.close_connection = True
        try:
            self.sse_write("open", {"id": "open", "time": int(time.time()), "event": "open", "topic": topic})
            if since:
                if since == "all":
                    replay = old
                elif since.isdigit():
                    replay = [m for m in old if m["time"] >= int(since)]
                else:
                    ids = [m["id"] for m in old]
                    replay = old[ids.index(since) + 1:] if since in ids else []
                for m in replay:
                    self.sse_write(None, m)
            while True:
                try:
                    m = q.get(timeout=KEEPALIVE_SEC)
                except queue.Empty:
                    self.sse_write("keepalive", {"id": "ka", "time": int(time.time()), "event": "keepalive", "topic": topic})
                    continue
                if m is None:
                    break
                self.sse_write(None, m)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            with STATE.lock:
                lst = STATE.subs.get(topic, [])
                if q in lst:
                    lst.remove(q)


# ======================================================================
# 起動
# ======================================================================
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    args = ap.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    srv.daemon_threads = True
    print("PORT", srv.server_address[1], flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    sys.exit(main())
