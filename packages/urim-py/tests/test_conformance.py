import os
import subprocess
import sys
from pathlib import Path


def test_independent_http_client_conformance():
    result = subprocess.run(
        [sys.executable, str(Path(__file__).resolve().parents[2] / "conformance/python.py")],
        env={k: v for k, v in os.environ.items() if not k.startswith("URIM_CONFORMANCE_")},
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr
