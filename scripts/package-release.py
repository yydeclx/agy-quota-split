"""Produce installer-free Windows and native-launcher Mac ZIPs from a built checkout."""
from hashlib import sha256
from json import loads
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
VERSION = MANIFEST["version"]
NAME = MANIFEST["name"]
OUT = ROOT / "release" / ("v" + VERSION)
COPY = """
import { copyDistribution } from './scripts/distribution.mjs';
copyDistribution(process.cwd(), process.argv[1], { macOS: process.argv[2] === 'mac' });
"""


def package(mac):
    suffix = "-macos-arm64" if mac else ""
    archive = OUT / f"{NAME}-v{VERSION}{suffix}.zip"
    with TemporaryDirectory() as scratch:
        stage = Path(scratch) / NAME
        run(["node", "--input-type=module", "-e", COPY, str(stage), "mac" if mac else "win"],
            cwd=ROOT, check=True)
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
            for file in sorted(stage.rglob("*"), key=lambda p: p.as_posix()):
                if not file.is_file():
                    continue
                # Finder's Archive Utility uses these Unix attributes even for Windows-built ZIPs.
                info = ZipInfo(file.relative_to(scratch).as_posix(), (2026, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = (0o100755 if file.suffix in {".sh", ".command"} else 0o100644) << 16
                data = file.read_bytes()
                if file.suffix != ".png":
                    data = data.replace(b"\r\n", b"\n")
                bundle.writestr(info, data, compress_type=ZIP_DEFLATED, compresslevel=9)
        with ZipFile(archive) as bundle:
            if bundle.testzip() is not None:
                raise ValueError("ZIP integrity failure")
            if mac:
                for f in ["Install.command", "Check.command", "scripts/macos-node.sh"]:
                    if bundle.getinfo(NAME + "/" + f).external_attr >> 16 != 0o100755:
                        raise ValueError("Missing execute permission: " + f)
    return sha256(archive.read_bytes()).hexdigest() + "  " + archive.name + "\n"


if __name__ == "__main__":
    if loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"] != VERSION:
        raise ValueError("Version mismatch")
    OUT.mkdir(parents=True, exist_ok=True)
    hashes = package(False) + package(True)
    (OUT / "SHA256SUMS.txt").write_bytes(hashes.encode("ascii"))
    print(hashes, end="")
