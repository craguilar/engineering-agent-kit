#!/usr/bin/env python3
"""Export a local Cursor marketplace from the canonical kit files."""
from __future__ import annotations

import argparse
import json
import re
import shutil
from pathlib import Path

from kit import ROOT, load_roles, make_agent

# Keep the distribution limited to the skill and its documented references.
SKILL_PATH = Path("skills/software-delivery")
SKILL_FILES = ("SKILL.md", "references/evidence.md", "references/handoffs.md")


def source_file(relative: Path) -> Path:
    path = ROOT
    for part in relative.parts:
        path = path / part
        if path.is_symlink():
            raise ValueError(f"Refusing symlink in plugin source: {path}")
    if not path.is_file():
        raise ValueError(f"Missing or non-file plugin source: {path}")
    return path


def manifest_bytes(manifest: dict) -> bytes:
    return (json.dumps(manifest, indent=2) + "\n").encode("utf-8")


def plugin_files() -> dict[Path, bytes]:
    package = json.loads(source_file(Path("package.json")).read_bytes())
    manifest = {key: package.get(key) for key in ("name", "description", "version", "license")}
    if any(not isinstance(value, str) or not value for value in manifest.values()):
        raise ValueError("package.json must define the plugin name, description, version and license")
    name = manifest["name"]
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", name):
        raise ValueError(f"Invalid Cursor plugin name: {name!r}")

    plugin = Path(name)
    marketplace = {
        "name": name,
        "owner": {"name": "Engineering Agent Kit"},
        "plugins": [{"name": name, "source": name}],
    }
    files = {
        Path(".cursor-plugin/marketplace.json"): manifest_bytes(marketplace),
        plugin / ".cursor-plugin/plugin.json": manifest_bytes(manifest),
        plugin / "LICENSE": source_file(Path("LICENSE")).read_bytes(),
    }
    for filename in SKILL_FILES:
        relative = SKILL_PATH / filename
        files[plugin / relative] = source_file(relative).read_bytes()

    source_file(Path("agents/roles.json"))
    for role, metadata in load_roles(ROOT).items():
        relative = Path("agents") / f"{role}.md"
        instructions = source_file(relative).read_text(encoding="utf-8").strip()
        files[plugin / relative] = make_agent(
            "cursor", role, metadata, instructions, cursor_plugin=True,
        ).encode("utf-8")
    return files


def write_plugin(output: Path, files: dict[Path, bytes]) -> None:
    output.mkdir(mode=0o700)
    try:
        for relative, content in sorted(files.items()):
            destination = output / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            with destination.open("xb") as file:
                file.write(content)
    except (OSError, KeyboardInterrupt):
        shutil.rmtree(output)
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="New directory for the marketplace")
    args = parser.parse_args(argv)
    try:
        files = plugin_files()
        write_plugin(args.output, files)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(f"Exported Cursor marketplace to {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
