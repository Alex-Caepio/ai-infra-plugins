"""Install the private PG18 pgvector extension on Debian amd64 without sudo.

The managed PostgreSQL URL discovers the directory. System PostgreSQL files
and external databases are left untouched. Pass --package for offline setup.
"""
import argparse
import hashlib
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile
from urllib.request import urlopen


VERSION = "0.8.7"
URL = f"https://deb.debian.org/debian/pool/main/p/pgvector/postgresql-18-pgvector_{VERSION}-1_amd64.deb"
SHA256 = "fd45bea1f14f4d577e508afe5d6b38b757780c363c27993686ae126aba82d348"


def install(package=None):
    if os.getuid() == 0:
        raise SystemExit("Run this installer as the Workbench user, without sudo.")
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise SystemExit("Install your platform's pgvector package for the PostgreSQL server instead.")
    libc, version = platform.libc_ver()
    if libc != "glibc" or tuple(map(int, version.split(".")[:2])) < (2, 38):
        raise SystemExit("The Debian build needs glibc 2.38 or newer.")
    base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    target = Path(os.environ.get("AI_INFRA_PGVECTOR_DIR") or base / "ai-infra-langgraph/pgvector/18")
    if not re.fullmatch(r"/[a-zA-Z0-9._/-]+", str(target)) or target != target.resolve():
        raise SystemExit("Use an absolute, non-symlink AI_INFRA_PGVECTOR_DIR without spaces or special characters.")
    marker = target / "package.sha256"
    if target.exists():
        if marker.is_file() and marker.read_text().strip() == SHA256:
            return target
        raise SystemExit(f"Refusing to overwrite an existing directory: {target}")
    target.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        root = Path(temp)
        if package:
            data = package.read_bytes()
        else:
            with urlopen(URL, timeout=60) as response:
                data = response.read(1024 * 1024)
        if hashlib.sha256(data).hexdigest() != SHA256:
            raise SystemExit("Debian package checksum mismatch. No extension installed.")
        archive = root / "pgvector.deb"
        archive.write_bytes(data)
        subprocess.run(["dpkg-deb", "--extract", archive, root], check=True)
        extension = root / "usr/share/postgresql/18/extension"
        dest = root / "install"
        dest.mkdir(mode=0o700)
        (dest / "extension").mkdir(mode=0o700)
        shutil.copyfile(root / "usr/lib/postgresql/18/lib/vector.so", dest / "vector.so")
        shutil.copyfile(root / "usr/share/doc/postgresql-18-pgvector/copyright", dest / "copyright")
        sql = f"vector--{VERSION}.sql"
        shutil.copyfile(extension / sql, dest / "extension" / sql)
        # PostgreSQL records this absolute library path when CREATE EXTENSION
        # runs. Existing connections never need a different dynamic_library_path.
        control = (extension / "vector.control").read_text()
        (dest / "extension/vector.control").write_text(
            control.replace("$libdir/vector", str(target / "vector"))
        )
        (dest / marker.name).write_text(SHA256 + "\n")
        dest.rename(target)
    return target


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--package", type=Path, help="Local copy of " + URL.split("/")[-1])
    print(install(args.parse_args().package))
