"""Read display timestamps, preserving variable frame intervals and edit-list offsets."""
import json
import sys
import av

with av.open(sys.argv[1], format=sys.argv[2], options={"protocol_whitelist": "file"}) as container:
    stream = container.streams.video[0]
    start = (container.start_time / av.time_base if container.start_time is not None
             else float((stream.start_time or 0) * stream.time_base))
    timestamps = [round(max(0, float(frame.pts * frame.time_base) - start), 6)
                  for frame in container.decode(stream) if frame.pts is not None]
print(json.dumps(sorted(set(timestamps)), separators=(",", ":")))
