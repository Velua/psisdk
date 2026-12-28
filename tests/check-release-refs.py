#!/usr/bin/env python3
"""Offline documentation check for maintainers. Run with Python 3.11+."""
import json
from pathlib import Path
import re
import sys
import tomllib


ROOT = Path(__file__).resolve().parents[1]
PLATFORMS = ("macos-arm64", "linux-x86_64")


def check(root):
    manifest = tomllib.loads((root / "native/Cargo.toml").read_text(encoding="utf-8"))
    current = "v" + manifest["package"]["version"]
    release = json.loads((root / "release.json").read_bytes())
    base = f"github.com/{release['repository']}/releases/"
    required = {f"psidk-{platform}.tar.gz" for platform in PLATFORMS} | {"SHA256SUMS"}
    clients = {f"clpsi-{platform}.tar.gz" for platform in PLATFORMS}
    assets = {current: required | clients}

    if release["tag"] != current:
        yield f"release.json: expected {current}"
    for pack in ("common", "cpp", "rust"):
        assets.setdefault(release["tag"], set()).add(release["packs"][pack]["name"])
    units = root / "native/units.json"
    if units.is_file():
        archive = json.loads(units.read_bytes())["archive"]
        assets.setdefault(archive.get("tag", current), set()).add(archive["name"])

    allowed = {f"tag/{tag}" for tag in assets}
    allowed.update(f"download/{tag}/{name}" for tag, names in assets.items() for name in names)
    # Include bare URLs and Markdown reference definitions. Ignore source
    # revisions and recorded measurements, which can name historical versions.
    pattern = re.compile(r"https?://" + re.escape(base) + r"""([^\s<>()\[\]"'|?#`]+)""", re.I)
    guide = root / "README.md"
    seen = set()
    for path in [guide, *sorted((root / "verification").glob("*.md")),
                 *sorted((root / "native/src").rglob("*.rs")), *sorted((root / "native/src").rglob("*.mjs")),
                 *sorted((root / "tools").glob("*.py")), *sorted((root / "tools").glob("*.sh"))]:
        for line, text in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            for match in pattern.finditer(text):
                route = match[1]
                if route not in allowed or not match[0].startswith("https://"):
                    yield f"{path.relative_to(root)}:{line}: unsupported release link {match[0]}"
                elif path == guide:
                    seen.add(route)

    for asset in sorted(required):
        if f"download/{current}/{asset}" not in seen:
            yield f"README.md: missing {current} download for {asset}"
    if f"tag/{current}" not in seen and not all(f"download/{current}/{name}" in seen for name in clients):
        yield f"README.md: link to clpsi on the {current} release page or both current archives"


if __name__ == "__main__":
    errors = list(check(ROOT))
    if errors:
        sys.exit("\n".join(errors))
    print("PsiSDK release links match the CLI version and pinned SDK inputs.")
