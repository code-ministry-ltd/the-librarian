"""The 4 sacred read-only v2 tool schemas — exact parity with @the-librarian/core."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from librarian.provider import TOOL_NAMES, tool_schemas

EXPECTED_NAMES = [
    "list_sessions",
    "search_sessions",
    "read_session",
    "query_sessions",
]

EXPECTED_REQUIRED: dict[str, list[str]] = {
    "list_sessions": [],
    "search_sessions": ["query"],
    "read_session": ["reads"],
    "query_sessions": ["sql"],
}

FORBIDDEN_WRITE_OR_V1_TOOLS = {
    "recall",
    "remember",
    "flag_memory",
    "store_handoff",
    "list_handoffs",
    "claim_handoff",
    "search_references",
    "journal",
}


def _by_name() -> dict[str, dict]:
    return {schema["name"]: schema for schema in tool_schemas()}


def test_exactly_four_read_only_tools_with_canonical_names() -> None:
    schemas = tool_schemas()
    assert [s["name"] for s in schemas] == EXPECTED_NAMES
    assert TOOL_NAMES == frozenset(EXPECTED_NAMES)
    assert not (TOOL_NAMES & FORBIDDEN_WRITE_OR_V1_TOOLS)


def test_every_schema_is_openai_function_format() -> None:
    for schema in tool_schemas():
        assert set(schema.keys()) == {"name", "description", "parameters"}
        assert isinstance(schema["description"], str) and schema["description"]
        params = schema["parameters"]
        assert params["type"] == "object"
        assert isinstance(params["properties"], dict) and params["properties"]
        assert params.get("additionalProperties") is False
        for required in params.get("required", []):
            assert required in params["properties"]
        json.dumps(schema)


def test_required_params_match_v2_contract() -> None:
    by_name = _by_name()
    for name, expected in EXPECTED_REQUIRED.items():
        assert by_name[name]["parameters"].get("required", []) == expected, name


def test_schemas_are_fresh_copies_per_call() -> None:
    first = tool_schemas()
    first[1]["parameters"]["properties"]["query"]["type"] = "mutated"
    assert tool_schemas()[1]["parameters"]["properties"]["query"]["type"] == "string"


_CORE_MCP_DIST = (
    Path(__file__).resolve().parents[3] / "packages" / "core" / "dist" / "mcp-server.js"
)


@pytest.mark.skipif(
    not _CORE_MCP_DIST.is_file() or shutil.which("node") is None,
    reason="built @the-librarian/core dist or node not available",
)
def test_exact_deep_parity_with_core_mcp_tools() -> None:
    """Mechanically compare every tool name, description, and inputSchema against
    CORE_MCP_TOOLS exported by packages/core/dist/mcp-server.js."""
    node_bin = shutil.which("node")
    assert node_bin is not None
    script = (
        f"import {{ CORE_MCP_TOOLS }} from {json.dumps(_CORE_MCP_DIST.as_uri())};"
        "console.log(JSON.stringify(CORE_MCP_TOOLS.map("
        "t => ({name: t.name, description: t.description, parameters: t.inputSchema}))));"
    )
    proc = subprocess.run(  # noqa: S603 - fixed local node binary reading built monorepo dist
        [node_bin, "--input-type=module", "-e", script],
        check=True,
        capture_output=True,
        text=True,
    )
    canonical = json.loads(proc.stdout)
    assert tool_schemas() == canonical
