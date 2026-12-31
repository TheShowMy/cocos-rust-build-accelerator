"""Build a Creator project extension. Only explicitly listed files can ship."""
import hashlib
import json
import re
import stat
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
NAME = "rust-build-accelerator"
FILES = (
    "package.json", "README.md", "LICENSE",
    "builder.js", "hooks.js", "atlas.js", "babel.cjs", "bundles.cjs",
    "classic-io.cjs", "classic.cjs", "frames.cjs", "resources.cjs",
    "script-worker.cjs", "worker.cjs",
    "stage.node", "resources.exe", "stage-darwin.node", "resources",
)


def package(tag=None):
    manifest = json.loads((ROOT / "package.json").read_bytes())
    version = manifest["version"]
    if manifest["name"] != NAME or not re.fullmatch(r"(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}", version):
        raise ValueError("Invalid extension name or version")
    if tag is not None and tag != f"v{version}":
        raise ValueError(f"Expected tag v{version}, got {tag!r}")

    DIST.mkdir(exist_ok=True)
    output = DIST / f"{NAME}.zip"
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for name in FILES:
            path = ROOT / name
            if path.is_symlink() or not path.is_file() or not path.stat().st_size:
                raise ValueError(f"Missing or invalid input: {name}")
            entry = ZipInfo(name)  # stable timestamp, no parent folder
            entry.create_system = 3
            mode = 0o755 if name == "resources" else 0o644
            entry.external_attr = (stat.S_IFREG | mode) << 16
            archive.writestr(entry, path.read_bytes(), compress_type=ZIP_DEFLATED)

    with ZipFile(output) as archive:
        if archive.namelist() != list(FILES) or archive.getinfo("resources").external_attr >> 16 != 0o100755:
            raise ValueError("Invalid ZIP layout or macOS executable mode")
        for name in FILES:
            if archive.read(name) != (ROOT / name).read_bytes():
                raise ValueError(f"Invalid ZIP content: {name}")
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    checksum = f"{digest}  {output.name}\n"
    output.with_suffix(".zip.sha256").write_bytes(checksum.encode("ascii"))
    print(f"{NAME} v{version}, {len(FILES)} files\n{checksum}", end="")


if __name__ == "__main__":
    package(*sys.argv[1:])
