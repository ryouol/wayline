import os
import subprocess
import sys

import pytest


@pytest.mark.parametrize("existing", [None, "0", "1"])
def test_onnx_telemetry_is_disabled_before_sdk_initialization(tmp_path, existing):
    # An SDK stand-in rejects initialization itself, so an API-only opt-out
    # after import cannot accidentally satisfy this regression check.
    (tmp_path / "onnxruntime.py").write_text(
        "import os\n"
        "assert os.environ.get('ORT_DISABLE_TELEMETRY') == '1'\n"
        "disabled = False\n"
        "def disable_telemetry_events():\n"
        "    global disabled\n"
        "    disabled = True\n"
    )
    environment = os.environ.copy()
    environment["PYTHONPATH"] = str(tmp_path)
    if existing is None:
        environment.pop("ORT_DISABLE_TELEMETRY", None)
    else:
        environment["ORT_DISABLE_TELEMETRY"] = existing
    subprocess.run(
        [
            sys.executable,
            "-c",
            "from lingbot_map.onnx_runtime import onnxruntime; assert onnxruntime.disabled",
        ],
        env=environment,
        check=True,
        timeout=20,
    )
