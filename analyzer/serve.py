"""Local preview of the DMV Transit Analyzer, at the same addresses as on dmvtransit.com.

    python analyzer/serve.py [port]        (default 8771)

Reuses the Colorado map's preview server (byte ranges, keep-alive). The basemap is the
app's own data/map/dmv.pmtiles.
"""
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "coco"))
from serve import STATIC, Handler as Base, Server  # noqa: E402

PAGE = "/dmvtransit-analyzer/"
FILES = {"": "index.html", "index.html": "index.html", "app.js": "app.js", "app.css": "app.css",
         "data/demand.json": "data/demand.json",
         **{f: f for f in ("planner.js", "model.js", "worker.js", "engine.js")},
         **{f"data/model/{f}.json": f"data/model/{f}.json"
            for f in ("network", "demand", "counts", "zones", "summary", "corridors", "routes")}}


class Handler(Base):
    def translate_path(self, path):
        path = path.split("?", 1)[0]
        if path.startswith("/static/"):
            return super().translate_path(path)
        if path == "/tiles/dmv.pmtiles":
            return str(REPO / "data" / "map" / "dmv.pmtiles")
        if path == "/favicon.ico":
            return str(STATIC / "brand" / "favicon.ico")
        name = FILES.get(path[len(PAGE):]) if path.startswith(PAGE) else None
        return str(REPO / "analyzer" / (name or "missing"))


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8771
    print(f"DMV Transit Analyzer: http://localhost:{port}{PAGE}", flush=True)
    Server(("127.0.0.1", port), Handler).serve_forever()
