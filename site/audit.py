"""Audit the generated HTML in both hosting layouts without a browser."""
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath
from urllib.parse import urljoin, urlparse, unquote
import json
import re
import sys


class Page(HTMLParser):
    def __init__(self, file):
        super().__init__()
        self.tags = []
        self.ids = set()
        self.duplicates = set()
        self.feed(file.read_text(encoding="utf-8"))

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if "id" in attrs:
            if attrs["id"] in self.ids:
                self.duplicates.add(attrs["id"])
            self.ids.add(attrs["id"])
        self.tags.append((tag, attrs))


root = Path(sys.argv[1]).resolve()
canonical = sys.argv[2]
expected = json.loads(sys.argv[3])
errors = []
pages = {str(file.relative_to(root)): Page(file) for file in root.rglob("*.html")}
allowed_downloads = set(json.loads((root / "assets/release-links.json").read_text(encoding="utf-8")))
seen_downloads = set()
for language, files in expected.items():
    other = next(locale for locale in expected if locale != language)
    for name, counterpart in zip(files, expected[other], strict=True):
        if name not in pages or ("html", {"lang": language}) not in pages[name].tags:
            errors.append(f"Missing {language} page or language declaration: {name}")
            continue
        switches = [attrs.get("href", "") for tag, attrs in pages[name].tags if tag == "a" and attrs.get("hreflang") == other]
        source = canonical + name.removesuffix("index.html")
        target = canonical + counterpart.removesuffix("index.html")
        if len(switches) != 1 or urljoin(source, switches[0]) != target:
            errors.append(f"{name}: language switch does not point to the {other} page")

secondary = "https://preview.invalid/"
repo_mount = "/MossBand/"
for name, page in pages.items():
    if page.duplicates:
        errors.append(f"{name}: duplicate ids {sorted(page.duplicates)}")
    for tag, attrs in page.tags:
        if tag == "base":
            errors.append(f"{name}: unexpected base element")
        href = attrs.get("href", "")
        path = unquote(urlparse(href).path).lower()
        if path.endswith((".app.tar.gz", ".sig")) or PurePosixPath(path).name == "latest.json":
            errors.append(f"{name}: linked an in-app update file {href!r}")
        suffix = PurePosixPath(path).suffix
        binary = suffix in {".dmg", ".pkg", ".zip", ".msi", ".exe", ".appimage", ".deb", ".rpm", ".apk", ".ipa"}
        if "data-release-file" in attrs or "download" in attrs or "/releases/download/" in href or binary and urlparse(href).netloc:
            href = attrs.get("href")
            if href not in allowed_downloads:
                errors.append(f"{name}: missing verified release file {href!r}")
            seen_downloads.add(href)
        refresh = tag == "meta" and attrs.get("http-equiv", "").lower() == "refresh"
        if refresh or "ping" in attrs or "style" in attrs:
            errors.append(f"{name}: unexpected automatic navigation, ping or inline CSS")
        if tag in {"form", "iframe", "audio", "video", "object", "embed", "script", "source", "img", "link", "input"}:
            pulls = [attrs[key] for key in ["src", "poster", "action", "data", "formaction"] if attrs.get(key)]
            for candidate in attrs.get("srcset", "").split(","):
                values = candidate.split()
                if values:
                    pulls.append(values[0])
            if tag == "link" and not set(attrs.get("rel", "").split()) <= {"canonical", "alternate"}:
                pulls.append(attrs.get("href", ""))
            for value in pulls:
                if not value or re.match(r"^(?:[a-z][a-z0-9+.-]*:|//|/)", value, re.I):
                    errors.append(f"{name}: non-relative or third-party resource {value!r}")
        for key in ("aria-controls", "aria-labelledby", "aria-describedby", "for"):
            # The app fills a few optional descriptions dynamically.
            if name != "demo/index.html" and key in attrs:
                for identifier in attrs[key].split():
                    if identifier not in page.ids:
                        errors.append(f"{name}: {key} refers to missing #{identifier}")
        for key in ("href", "src", "poster", "data-demo-src"):
            if key not in attrs or attrs[key] is None:
                continue
            value = attrs[key]
            url = urlparse(value)
            if url.scheme not in ("", "https", "http") or url.scheme and not url.netloc:
                errors.append(f"{name}: unsafe link {value}")
                continue
            if url.netloc:
                if value.startswith(canonical):
                    dest = value[len(canonical):]
                    if not (root / dest).is_file() and not (root / dest / "index.html").is_file():
                        errors.append(f"{name}: broken canonical link {value}")
                continue
            public = name.removesuffix("index.html")
            for mount in ("/", repo_mount):
                visited = urlparse(urljoin(secondary + mount.lstrip("/") + public, value))
                if not visited.path.startswith(mount):
                    errors.append(f"{name}: {value!r} leaves mount {mount}")
                    continue
                relative = unquote(visited.path[len(mount):])
                file = root / relative
                if file.is_dir():
                    file /= "index.html"
                if not file.is_file() or not file.is_relative_to(root):
                    errors.append(f"{name}: {value!r} resolves to missing {relative!r} under {mount}")
                elif visited.fragment and str(file.relative_to(root)) in pages and unquote(visited.fragment) not in pages[str(file.relative_to(root))].ids:
                    errors.append(f"{name}: broken anchor {value!r} under {mount}")
        for candidate in attrs.get("srcset", "").split(","):
            values = candidate.split()
            if values and not (root / PurePosixPath(name).parent / unquote(values[0])).is_file():
                errors.append(f"{name}: broken srcset {values[0]!r}")
for stylesheet in root.rglob("*.css"):
    for target in re.findall(r"(?:url\(\s*|@import\s+)[\"']?([^\"')\s;]+)", stylesheet.read_text(encoding="utf-8")):
        if target.startswith("data:"):
            continue
        if re.match(r"^(?:[a-z]+:|/)", target, re.I) or not (stylesheet.parent / target).is_file():
            errors.append(f"{stylesheet.name}: missing or third-party CSS resource {target!r}")
if seen_downloads != allowed_downloads:
    errors.append("The download links do not match the verified release asset list")
if errors:
    sys.exit("\n".join(dict.fromkeys(errors)))
print(f"Audited {len(pages)} HTML files at both mount paths, {len(allowed_downloads)} release assets")
