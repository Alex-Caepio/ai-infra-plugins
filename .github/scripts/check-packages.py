"""Verify the four plugin catalogs and the contents of distributable archives."""

import json
import os
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def read_json(path):
    try:
        return json.loads(Path(path).read_bytes())
    except json.JSONDecodeError as error:
        raise SystemExit(f"{path} {error}") from error


def catalog(path, expected):
    entries = read_json(path)["plugins"]
    plugins = {item["name"]: item for item in entries}
    require(len(plugins) == len(entries), f"Duplicate plugin in {path}")
    require(plugins.keys() == expected, f"{path} has mismatched plugins {plugins.keys() ^ expected}")
    return plugins


def check_archive(archive, binaries):
    bad_file = archive.testzip()
    require(bad_file is None, f"Corrupt entry {bad_file} in {archive.filename}")
    for binary in binaries:
        entry = archive.getinfo(f"bin/{binary}")
        require(entry.file_size and (entry.external_attr >> 16) & 0o111,
                f"Empty or non-executable {entry.filename} in {archive.filename}")


def main(dist):
    paths = subprocess.check_output(["git", "ls-files", "-z", "*.json"]).decode().split("\0")
    for path in filter(None, paths):
        read_json(path)

    names = {path.parent.name for path in Path("plugins").glob("*/Cargo.toml")}
    claude = catalog(".claude-plugin/marketplace.json", names)
    codex = catalog(".agents/plugins/marketplace.json", names)
    antigravity = catalog("antigravity/marketplace.json", names)
    deepseek = read_json("deepseek/marketplace.json")["plugins"]
    require(deepseek.keys() == names, f"DeepSeek has mismatched plugins {deepseek.keys() ^ names}")
    engines = {plugin["binary"] for plugin in deepseek.values()}

    for name in sorted(names):
        root = Path("plugins") / name
        extension = Path("antigravity") / name
        binary = deepseek[name]["binary"]
        require(claude[name]["source"] == codex[name]["source"]["path"] == f"./{root}",
                f"Wrong marketplace path for {name}")
        require(os.access(root / "bin" / binary, os.X_OK), f"Missing executable for {name}")

        for path in (root / ".claude-plugin/plugin.json", root / ".codex-plugin/plugin.json",
                     extension / "plugin.json"):
            manifest = read_json(path)
            require(manifest["name"] == name, f"Incorrect name in {path}")
            require(manifest["version"] == claude[name]["version"] == antigravity[name]["version"],
                    f"Version mismatch for {name} in {path} or its catalogs")

        for path, prefix in ((root / ".mcp.json", "${CLAUDE_PLUGIN_ROOT}"),
                             (root / ".codex-mcp.json", "."), (extension / "mcp_config.json", ".")):
            server = read_json(path)["mcpServers"][name]
            require(server["command"] == f"{prefix}/bin/{binary}" and server["args"] == ["mcp"],
                    f"Incorrect MCP command in {path}")

        with ZipFile(dist / f"{name}-antigravity.zip") as archive:
            check_archive(archive, engines if name == "ai-infra-mod" else [binary])
            for entry in ("plugin.json", "mcp_config.json"):
                require(archive.read(entry) == (extension / entry).read_bytes(),
                        f"Unexpected {entry} in {archive.filename}")
        print(f"Checked {name}")

    with ZipFile("plugins/ai-infra-mod/dist/ai-infra-mod.mcpb") as archive:
        check_archive(archive, engines)
        require(json.loads(archive.read("manifest.json"))["name"] == "ai-infra-mod",
                "Unexpected Claude Desktop manifest")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
