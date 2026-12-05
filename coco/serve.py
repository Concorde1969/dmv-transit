"""Local preview server for the Colorado Connector map.

    python coco/serve.py [port]        (or set PORT; default 8766)

Serves this folder with what the map needs to load quickly:
  * HTTP Range requests, which the .pmtiles basemap is read with (Python's built-in
    http.server ignores Range);
  * keep-alive (HTTP/1.1), so the many small tile reads reuse one connection instead of
    opening a new one each;
  * browser caching for the basemap, fonts, sprites and vendor scripts;
  * no per-request log lines (printing each tile read to a Windows console is slow).
"""
import email.utils
import os
import re
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
# The map engine, fonts and sprites are the DMV Transit app's own copies (on dmvtransit.com
# the app serves them at the same /static/map/ address).
STATIC = ROOT.parent / "src" / "transit_mcp" / "chat" / "static"
CACHED = ("/static/", "/data/colorado.pmtiles")   # change rarely: cache for a day


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                      ".mjs": "text/javascript", ".js": "text/javascript",
                      ".geojson": "application/geo+json", ".pmtiles": "application/octet-stream",
                      ".pbf": "application/x-protobuf"}

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def translate_path(self, path):
        if path.startswith("/static/"):
            return super().translate_path(path).replace(str(ROOT / "static"), str(STATIC), 1)
        return super().translate_path(path)

    def log_message(self, fmt, *args):
        if args and str(args[1])[:1] in ("4", "5"):     # still report errors
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("Accept-Ranges", "bytes")
        path = self.path.split("?", 1)[0]
        cache = "public, max-age=86400" if path.startswith(CACHED) else "no-cache"
        self.send_header("Cache-Control", cache)
        super().end_headers()

    def _etag(self, path):
        st = os.stat(path)
        return f'"{st.st_mtime_ns:x}-{st.st_size:x}"'

    def send_head(self):
        path = self.translate_path(self.path)
        if not os.path.isfile(path):
            return super().send_head()
        etag = self._etag(path)
        rng = self.headers.get("Range", "")
        if not rng and self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return None
        size = os.path.getsize(path)
        m = re.match(r"bytes=(\d*)-(\d*)$", rng)
        if m:
            start = int(m[1]) if m[1] else max(0, size - int(m[2]))
            end = min(int(m[2]), size - 1) if m[1] and m[2] else size - 1
            if start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return None
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            start, end = 0, size - 1
            self.send_response(200)
        f = open(path, "rb")
        f.seek(start)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("ETag", etag)
        self.send_header("Last-Modified", email.utils.formatdate(os.path.getmtime(path), usegmt=True))
        self.end_headers()
        self._remaining = end - start + 1
        return f

    def copyfile(self, src, dst):
        n = getattr(self, "_remaining", None)
        if n is None:
            return super().copyfile(src, dst)
        while n > 0:
            chunk = src.read(min(262144, n))
            if not chunk:
                break
            dst.write(chunk)
            n -= len(chunk)
        self._remaining = None


class Server(ThreadingHTTPServer):
    allow_reuse_address = False   # on Windows, reuse lets two servers share a port silently
    daemon_threads = True


if __name__ == "__main__":
    port = int(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("PORT", 8766))
    httpd = Server(("127.0.0.1", port), Handler)
    print(f"Colorado Connector map: http://localhost:{port}/", flush=True)
    httpd.serve_forever()
