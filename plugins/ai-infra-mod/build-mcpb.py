"""Rebuild the Linux desktop bundle using only this plugin's staged files."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
BIN = ROOT / "bin"
ROUTER = BIN / "ai-infra-mod"


def manifest():
    plugin = json.loads((ROOT / ".codex-plugin/plugin.json").read_bytes())
    return {
        "$schema": "https://raw.githubusercontent.com/anthropics/mcpb/main/schemas/mcpb-manifest-v0.4.schema.json",
        "manifest_version": "0.4",
        **{key: plugin[key] for key in ("name", "version", "description", "author", "homepage", "license", "keywords")},
        "display_name": plugin["interface"]["displayName"],
        "long_description": plugin["interface"]["longDescription"],
        "repository": {"type": "git", "url": plugin["repository"]},
        "icon": "icon.png",
        "compatibility": {"claude_desktop": ">=0.10.0", "platforms": ["linux"]},
        "user_config": {
            "projectDir": {
                "type": "directory",
                "title": "Project Directory",
                "description": "Repository/workspace directory exposed to AI Infrastructure tools",
                "default": "${HOME}",
                "required": True,
            },
        },
        "server": {
            "type": "binary",
            "entry_point": "bin/ai-infra-mod",
            "mcp_config": {
                "command": "${__dirname}/bin/ai-infra-mod",
                "args": ["mcp"],
                "env": {"AI_INFRA_ROOT": "${user_config.projectDir}", "AI_INFRA_RESTRICT_ROOT": "1"},
            },
        },
        "tools_generated": True,
    }


def build():
    # Query the router's registry so adding a backend cannot leave it out of the bundle.
    status = json.loads(subprocess.check_output(
        [ROUTER, "status", "--json"], cwd=ROOT, env={**os.environ, "AI_INFRA_BIN_DIR": str(BIN)}
    ))
    metadata = manifest()
    if status["version"] != metadata["version"]:
        raise SystemExit("Router and plugin versions differ")
    files = {"LICENSE": ROOT / "LICENSE", "README.md": ROOT / "README.md", "icon.png": ROOT / "assets/icon.png"}
    for path in [ROUTER, *(Path(item["binary"]) for item in status["backends"])]:
        if path.parent != BIN or path.is_symlink() or not path.is_file() or not os.access(path, os.X_OK):
            raise SystemExit(f"Expected a staged executable in bin/: {path}")
        files[f"bin/{path.name}"] = path

    dest = ROOT / "dist/ai-infra-mod.mcpb"
    dest.parent.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=dest.parent) as tmp:
        archive = Path(tmp) / dest.name
        with ZipFile(archive, "w") as bundle:
            for name, path in sorted(files.items()):
                info = ZipInfo(name)
                info.external_attr = (0o100755 if path.parent == BIN else 0o100644) << 16
                bundle.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED)
            info = ZipInfo("manifest.json")
            info.external_attr = 0o100644 << 16
            bundle.writestr(info, json.dumps(metadata, indent=2) + "\n", compress_type=ZIP_DEFLATED)
        archive.replace(dest)
    print(f"{dest.name}  {dest.stat().st_size} bytes  SHA256 {hashlib.sha256(dest.read_bytes()).hexdigest()}")


if __name__ == "__main__":
    build()
