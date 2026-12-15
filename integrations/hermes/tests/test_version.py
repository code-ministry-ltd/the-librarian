"""The Hermes plugin's versions move in lockstep with the npm packages (release-please)."""

from __future__ import annotations

import json
import re
from pathlib import Path

import librarian

ROOT = Path(__file__).resolve().parents[3]


def test_plugin_versions_match_the_release() -> None:
    plugin_yaml = (ROOT / "integrations/hermes/librarian/plugin.yaml").read_text(encoding="utf-8")
    match = re.search(r'^version:\s*"([^"]+)"', plugin_yaml, re.MULTILINE)
    assert match is not None
    release = json.loads((ROOT / "packages/cli/package.json").read_text(encoding="utf-8"))[
        "version"
    ]
    assert librarian.__version__ == match.group(1) == release
