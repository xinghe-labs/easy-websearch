"""Run page and research entry points against an offline HTTP fixture."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time

REPO = Path(__file__).resolve().parents[1]
PARAGRAPH = "Quarterly audited operating data and retained fiscal summary. " * 9
START = f"<html><body><article><p>{PARAGRAPH}</p>".encode()
TAIL = "KEPT-ONLY-AT-END"
END = f"<p>Final audited conclusion {TAIL}.</p></article></body></html>".encode()
FULL_BODY = START + END
OLD_DATE, CURRENT_DATE = "2019-01-01", "2026-03-14"


class Fixture(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_CONNECT(self):
        # Fallback readers are routed here too. The fixture never tunnels out.
        self.send_error(503)

    def reply(self, data, content_type="text/html", framing="length"):
        self.send_response(200)
        self.send_header("Content-Type", f"{content_type}; charset=utf-8")
        self.send_header("Connection", "close")
        if framing in ("length", "short"):
            length = len(FULL_BODY) if framing == "short" else len(data)
            self.send_header("Content-Length", str(length))
        if framing in ("chunked", "incomplete-chunk", "slow-chunks"):
            self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        if framing == "slow-chunks":
            # No idle gap reaches a second, but the full response takes longer.
            chunks = [data[start:start + 200] for start in range(0, len(data), 200)]
            try:
                for index, chunk in enumerate(chunks):
                    if index:
                        time.sleep(0.55)
                    self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
            except ConnectionError:
                pass
        elif framing in ("chunked", "incomplete-chunk"):
            self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
            if framing == "chunked":
                self.wfile.write(b"0\r\n\r\n")
        else:
            self.wfile.write(data)

    def article(self, nodes, canonical=None):
        link = f'<link rel="canonical" href="{canonical}">' if canonical else ""
        graph = json.dumps({"@graph": nodes})
        body = f'<head>{link}<script type="application/ld+json">{graph}</script></head>'.encode()
        self.reply(FULL_BODY.replace(b"<html>", b"<html>" + body, 1))

    def do_GET(self):
        redirects = {"/old": "/story", "/old-only": "/requested-only", "/old-main": "/current-main",
                     "/invalid-redirect": "http://["}
        if self.path == "/slow-redirect":
            time.sleep(0.575)
            self.send_response(302)
            self.send_header("Location", "/waiting-target")
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif self.path == "/waiting-target":
            started = time.monotonic()
            self.connection.settimeout(3)
            try:
                if self.connection.recv(1):
                    return
            except ConnectionError:
                pass
            except TimeoutError:
                return
            finally:
                self.close_connection = True
            self.server.target_open_seconds = time.monotonic() - started
            self.server.target_closed.set()
        elif self.path in redirects:
            self.send_response(302)
            self.send_header("Location", redirects[self.path])
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif self.path == "/story":
            self.article([
                {"@type": "Article", "mainEntityOfPage": "/old", "datePublished": OLD_DATE},
                {"@type": "NewsArticle", "@id": "/canonical#article", "datePublished": CURRENT_DATE},
            ], canonical="/canonical")
        elif self.path == "/requested-only":
            self.article([{"@type": "Article", "mainEntityOfPage": "/old-only", "datePublished": OLD_DATE}])
        elif self.path == "/current-main":
            self.article([
                {"@type": "WebPage", "url": url,
                 "mainEntity": {"@type": "Article", "datePublished": day}}
                for url, day in (("/old-main", OLD_DATE), ("/current-main", CURRENT_DATE))
            ])
        elif self.path in ("/length", "/close", "/chunked", "/slow-chunks"):
            self.reply(FULL_BODY, framing=self.path[1:])
        elif self.path in ("/short", "/incomplete-chunk"):
            self.reply(START, framing=self.path[1:])
        elif self.path == "/recovering":
            self.server.recovery_requests += 1
            if self.server.recovery_requests == 1:
                self.reply(START, framing="short")
            else:
                self.reply(FULL_BODY)
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path != "/api/search":
            self.send_error(404)
            return
        if self.headers.get("Transfer-Encoding") == "chunked":
            while length := int(self.rfile.readline(), 16):
                self.rfile.read(length + 2)
            self.rfile.readline()
        else:
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
        url = f"http://127.0.0.1:{self.server.server_port}/recovering"
        result = {"title": "Quarterly audited result", "url": url, "snippet": "Quarterly operating data"}
        self.reply(json.dumps({"results": [result]}).encode(), content_type="application/json")


def run_json(runtime, entry, args, env):
    script = REPO / "scripts" / f"{entry}.{runtime[1]}"
    result = subprocess.run([*runtime[0], str(script), *args, "--json"], cwd=REPO, env=env,
                            capture_output=True, text=True, encoding="utf-8", timeout=15)
    assert result.returncode == 0, (script.name, result.stdout, result.stderr)
    return json.loads(result.stdout)


def check_runtime(server, runtime, env):
    base = f"http://127.0.0.1:{server.server_port}"
    for route in ("length", "close", "chunked"):
        page = run_json(runtime, "fetch", [f"{base}/{route}", "--timeout", "1"], env)
        assert page["ok"] and page["via"] == "direct" and not page["truncated"], (runtime, route, page)
        assert TAIL in page["content"], (runtime, route, page)
    for route in ("short", "incomplete-chunk", "slow-chunks"):
        page = run_json(runtime, "fetch", [f"{base}/{route}", "--timeout", "1"], env)
        assert not page["ok"], (runtime, route, page)
    server.target_closed.clear()
    page = run_json(runtime, "fetch", [f"{base}/slow-redirect", "--timeout", "1"], env)
    assert not page["ok"], (runtime, page)
    assert server.target_closed.wait(1), (runtime, "redirect target socket did not close")
    assert server.target_open_seconds < 0.85, (runtime, server.target_open_seconds)
    page = run_json(runtime, "fetch", [f"{base}/invalid-redirect", "--timeout", "1"], env)
    assert not page["ok"] and "redirect" in page["error"], (runtime, page)
    for route, expected in (("old", CURRENT_DATE), ("old-main", CURRENT_DATE), ("old-only", OLD_DATE)):
        page = run_json(runtime, "fetch", [f"{base}/{route}", "--timeout", "1"], env)
        assert page["ok"] and page["via"] == "direct", (runtime, route, page)
        assert page.get("published_date") == expected, (runtime, route, page)

    server.recovery_requests = 0
    args = ["quarterly audit", "--queries", "quarterly audit", "--engine", "degoog",
            "--max-searches", "1", "--max-fetches", "1"]
    for request_count, fetched, hits in ((1, False, 0), (2, True, 0), (2, True, 1)):
        pack = run_json(runtime, "research", args, env)
        assert pack["evidence"][0]["results"], (runtime, pack)
        evidence = pack["evidence"][0]["results"][0]
        assert server.recovery_requests == request_count, (runtime, request_count, evidence)
        assert pack["budget_used"]["cache_hits"] == hits, (runtime, pack["budget_used"])
        assert bool(evidence.get("fetched")) == fetched, (runtime, evidence)
        assert (TAIL in evidence.get("content_excerpt", "")) == fetched, (runtime, evidence)


with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server, tempfile.TemporaryDirectory() as scratch:
    server.target_closed = threading.Event()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_port}"
    try:
        for runtime in ((["node"], "mjs"), ([sys.executable, "-B"], "py")):
            directory = str(Path(scratch) / runtime[1])
            env = dict(os.environ, XDG_CACHE_HOME=directory, XDG_CONFIG_HOME=directory,
                       DEGOOG_URL=base, DEGOOG_API_KEY="", FIRECRAWL_API_KEY="",
                       EASY_WEB_SEARCH_FIRECRAWL_KEYS="", EASY_WEB_SEARCH_ALLOW_PRIVATE="1",
                       EASY_WEB_SEARCH_DIRECT="0", EASY_WEB_SEARCH_NO_CACHE="0", PYTHONUTF8="1")
            for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
                env[key] = base
            for key in ("NO_PROXY", "no_proxy"):
                env[key] = "127.0.0.1"
            check_runtime(server, runtime, env)
    finally:
        server.shutdown()
        thread.join()

print("Node and Python page transport, streaming deadlines, redirect metadata, and cache recovery passed.")
