#!/usr/bin/env python3
"""Run one minimal-agent turn through the bundled Python SDK runtime."""

from __future__ import annotations

import argparse
import os
from pathlib import Path

from neo_sdk import Neo


CONFIG = Path(__file__).with_name("minimal.cordis.yml")


def default_session_root() -> Path:
    """Use .neo-sessions, or a pre-rename .dsh-sessions while .neo-sessions does not exist yet."""
    current, legacy = Path(".neo-sessions"), Path(".dsh-sessions")
    return legacy if legacy.is_dir() and not current.exists() else current


def main() -> None:
    """Parse one task and print the agent's final response."""
    parser = argparse.ArgumentParser()
    parser.add_argument("prompt", help="Task for the minimal agent")
    parser.add_argument("--workspace", type=Path, default=Path.cwd())
    parser.add_argument("--session-root", type=Path, default=default_session_root())
    parser.add_argument("--session-id")
    parser.add_argument("--provider", default="neo-default-route")
    parser.add_argument("--model", default=os.environ.get("LLM_MODEL", "neo-default-model"))
    parser.add_argument("--max-tokens", type=int)
    args = parser.parse_args()

    workspace = args.workspace.resolve()
    session_root = args.session_root.resolve()
    with Neo(
        provider=args.provider,
        model=args.model,
        max_tokens=args.max_tokens,
        cwd=str(workspace),
        session_root=str(session_root),
        cordis=str(CONFIG.resolve()),
    ) as harness:
        result = harness.run(args.prompt, session_id=args.session_id)
    print(result.final_response)


if __name__ == "__main__":
    main()
