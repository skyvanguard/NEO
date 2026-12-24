"""Where the minimal JSON-RPC example keeps its sessions when --session-root is omitted."""

from __future__ import annotations

import runpy
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest


ROOT = Path(__file__).resolve().parents[3]
MINIMAL = runpy.run_path(ROOT / "examples" / "jsonrpc-agent" / "minimal.py")


def test_fresh_directory_uses_the_neo_session_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    assert MINIMAL["default_session_root"]() == Path(".neo-sessions")


def test_existing_pre_rename_session_root_keeps_serving(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".dsh-sessions").mkdir()
    assert MINIMAL["default_session_root"]() == Path(".dsh-sessions")


def test_neo_session_root_wins_once_it_exists(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".dsh-sessions").mkdir()
    (tmp_path / ".neo-sessions").mkdir()
    assert MINIMAL["default_session_root"]() == Path(".neo-sessions")


def test_a_file_named_like_the_pre_rename_root_is_not_a_session_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".dsh-sessions").write_text("")
    assert MINIMAL["default_session_root"]() == Path(".neo-sessions")


def test_main_resumes_from_the_pre_rename_root_when_no_root_is_given(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".dsh-sessions").mkdir()
    options: dict[str, object] = {}

    class RecordingNeo:
        def __init__(self, **received: object) -> None:
            options.update(received)

        def __enter__(self) -> RecordingNeo:
            return self

        def __exit__(self, *_exc: object) -> None:
            return None

        def run(self, _prompt: str, session_id: str | None = None) -> SimpleNamespace:
            return SimpleNamespace(final_response=session_id)

    # runpy returns a copy of the module globals; main() reads its own.
    monkeypatch.setitem(MINIMAL["main"].__globals__, "Neo", RecordingNeo)
    monkeypatch.setattr(sys, "argv", ["minimal.py", "task", "--session-id", "earlier"])
    MINIMAL["main"]()

    assert options["session_root"] == str(Path(".dsh-sessions").resolve())
