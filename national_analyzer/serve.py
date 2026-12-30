"""Local preview of the national long-distance map.

    python national_analyzer/serve.py [port]        (default 8772)

The Google Analytics tag is left out, so looking at the map here is never counted as a visit.
"""
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "coco"))
from serve import STATIC, Handler as Base, Server  # noqa: E402

PAGE = "/long-distance-analyzer/"
FILES = {"": "index.html", **{f: f for f in ("index.html", "app.js", "app.css", "planner.js", "model.js", "worker.js")},
         **{f"data/{f}": f"data/{f}" for f in ("map.json", "model.json", "pairs.bin.gz", "reach.bin.gz", "ratio.bin.gz")}}


TAG = re.compile(rb"<!-- Google tag.*?<!-- end Google tag -->\s*", re.S)


class Handler(Base):
    def do_GET(self):
        if self.path.split("?", 1)[0] not in (PAGE, PAGE + "index.html"):
            return super().do_GET()
        body = TAG.sub(b"", (REPO / "national_analyzer" / "index.html").read_bytes())
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def translate_path(self, path):
        path = path.split("?", 1)[0]
        if path.startswith("/static/"):
            return super().translate_path(path)
        if path == "/tiles/us.pmtiles":
            return str(REPO / "data" / "map" / "us.pmtiles")
        if path == "/favicon.ico":
            return str(STATIC / "brand" / "favicon.ico")
        name = FILES.get(path[len(PAGE):]) if path.startswith(PAGE) else None
        return str(REPO / "national_analyzer" / (name or "missing"))


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8772
    print(f"Long-distance map: http://localhost:{port}{PAGE}", flush=True)
    Server(("127.0.0.1", port), Handler).serve_forever()
