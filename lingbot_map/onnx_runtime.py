"""Initialize ONNX Runtime without its optional external telemetry."""

import os

# The API opt-out is too late for the 1.29 initialization event. Set this before
# importing the SDK, which also prevents creation of its persistent device ID.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"

import onnxruntime  # noqa: E402

onnxruntime.disable_telemetry_events()
