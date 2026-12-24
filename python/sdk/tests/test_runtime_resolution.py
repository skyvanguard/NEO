"""Keyless runtime-resolution tests; launch coverage lives in test_bundled_runtime.py."""

from __future__ import annotations

import json
import re
from pathlib import Path

import neo_runtime as runtime
import pytest

from neo_runtime import (
    RUNTIME_MODE_ENV_VAR,
    bundled_default_config_path,
    bundled_package_dir,
    resolve_bundled_launch_args,
)

_REPO_ROOT = Path(__file__).resolve().parents[3]
_BUILD_SCRIPT = _REPO_ROOT / "scripts" / "build-exe-for-python-sdk.ts"
_PLATFORM_MANIFEST = _REPO_ROOT / "python" / "sdk-runtime" / "platforms.json"


def _build_script_constant(name: str) -> str:
    """The string literal the runtime build script assigns to one of its constants."""
    match = re.search(rf"^const {name} = '([^']+)'$", _BUILD_SCRIPT.read_text(), re.MULTILINE)
    assert match is not None, f"{_BUILD_SCRIPT} no longer declares {name} as a string literal"
    return match.group(1)


def test_default_config_is_shipped_with_the_package() -> None:
    path = bundled_default_config_path()
    assert path == bundled_package_dir() / "runtime" / "cordis.yml"
    config = path.read_text()
    assert "@neo/agent-spine-demo" in config
    assert "@neo/session-persistence-jsonl" in config
    assert "@neo/session-checkpoint-policy" in config


def test_unknown_explicit_mode_fails_loud() -> None:
    with pytest.raises(ValueError, match="expected 'exe' or 'node'"):
        resolve_bundled_launch_args("bogus")


def test_unknown_env_mode_fails_loud(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(RUNTIME_MODE_ENV_VAR, "bogus")
    with pytest.raises(ValueError, match="expected 'exe' or 'node'"):
        resolve_bundled_launch_args()


def test_explicit_mode_wins_over_env_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(RUNTIME_MODE_ENV_VAR, "bogus")
    try:
        args = resolve_bundled_launch_args("exe")
    except FileNotFoundError:
        return  # explicit 'exe' was honored; only the artifact is missing
    assert args[0].endswith(("-x64", "-arm64"))


def test_runtime_requires_spawn_helper_only_on_macos(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime_dir = tmp_path / "runtime"
    runtime_dir.mkdir()
    linux = runtime_dir / "neo-jsonrpc-agent-pkg-linux-x64"
    linux.touch()
    (runtime_dir / "neo-jsonrpc-agent-pkg-macos-arm64").touch()
    monkeypatch.setattr(runtime, "bundled_package_dir", lambda: tmp_path)

    monkeypatch.setattr(runtime, "_current_platform_tag", lambda: "macos-arm64")
    with pytest.raises(FileNotFoundError, match="node-pty spawn helper"):
        runtime.bundled_runtime_path()
    monkeypatch.setattr(runtime, "_current_platform_tag", lambda: "linux-x64")
    assert runtime.bundled_runtime_path() == linux


def test_node_mode_launches_the_entry_the_build_script_deploys(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The build deploys its closure into runtime/node and names the entry inside it.
    entry = tmp_path / "runtime" / "node" / _build_script_constant("ENTRY_BIN")
    entry.parent.mkdir(parents=True)
    entry.touch()
    monkeypatch.setattr(runtime, "bundled_package_dir", lambda: tmp_path)
    monkeypatch.setattr(runtime.shutil, "which", lambda _name: "/usr/bin/node")

    assert resolve_bundled_launch_args("node") == ("/usr/bin/node", str(entry))


def test_resolver_opens_the_executable_the_build_and_the_wheel_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    basename = _build_script_constant("OUTPUT_BASENAME")
    runtime_dir = tmp_path / "runtime"
    runtime_dir.mkdir()
    monkeypatch.setattr(runtime, "bundled_package_dir", lambda: tmp_path)

    for platform_key, entry in json.loads(_PLATFORM_MANIFEST.read_text()).items():
        # The build writes <basename>-<platform>-<arch>; the wheel ships it under the manifest name.
        assert entry["executable"] == f"{basename}-{platform_key}"
        shipped = runtime_dir / entry["executable"]
        shipped.touch()
        Path(f"{shipped}-spawn-helper").touch()
        monkeypatch.setattr(runtime, "_current_platform_tag", lambda key=platform_key: key)
        assert runtime.bundled_runtime_path() == shipped
