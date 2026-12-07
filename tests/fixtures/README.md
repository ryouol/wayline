# Video regression fixtures

`vfr-test-pattern.mp4` is a 64×48 synthetic FFmpeg test pattern, generated locally
with FFmpeg 8.0.1 and libx264. It contains no uploaded or third-party footage.
It has ten frames at presentation times 0, .1, .2, .3, .4, .5, 1, 1.5, 2, 2.5 seconds.
It tests variable-frame-rate decoding; it is not model-quality acceptance data.

Reproduce:

```sh
ffmpeg -hide_banner -loglevel error \
  -f lavfi -i testsrc2=size=64x48:rate=10:duration=1 \
  -vf "setpts='if(lt(N,5),N/(10*TB),(0.5+(N-5)/2)/TB)'" \
  -fps_mode vfr -c:v libx264 -pix_fmt yuv420p vfr-test-pattern.mp4
```

`orientation-{0,90,180,270}.mp4` are 96×64 synthetic four-color quadrants,
encoded as four identical frames at 4 fps using FFmpeg 8.0.1 and libx264.
They contain no uploaded or third-party footage. Each file is about 1.8 KB;
the nonzero variants share the same encoded pixels with a display rotation
matrix in counterclockwise degrees. They test oriented dimensions and pixels,
including 180° rotation that does not change dimensions, without changing timing.

Reproduce from this directory:

```python
import subprocess
import numpy as np

frame = np.empty((64, 96, 3), dtype=np.uint8)
frame[:32, :48] = [240, 30, 30]
frame[:32, 48:] = [30, 230, 30]
frame[32:, :48] = [30, 30, 240]
frame[32:, 48:] = [230, 220, 30]
subprocess.run([
    "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo",
    "-pix_fmt", "rgb24", "-s", "96x64", "-r", "4", "-i", "pipe:0",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "orientation-0.mp4",
], input=frame.tobytes() * 4, check=True)
for angle in (90, 180, 270):
    subprocess.run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-display_rotation", str(angle), "-i", "orientation-0.mp4",
        "-c", "copy", f"orientation-{angle}.mp4",
    ], check=True)
```
