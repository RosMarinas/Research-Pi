// Byte offsets allow incremental reads without splitting a multibyte character.
export async function* sessionLines(file, startOffset = 0) {
  let offset = startOffset,
    len = 0,
    parts = [];
  for await (const chunk of file.createReadStream({
    start: startOffset,
    autoClose: false,
  })) {
    let start = 0;
    for (
      let end = chunk.indexOf(10);
      end >= 0;
      end = chunk.indexOf(10, start)
    ) {
      const part = chunk.subarray(start, end);
      parts.push(part);
      len += part.length;
      const lineLen = len;
      const text =
        parts.length === 1
          ? parts[0].toString("utf8")
          : Buffer.concat(parts, lineLen).toString("utf8");
      yield {
        offset,
        length: lineLen,
        nextOffset: offset + lineLen + 1,
        terminated: true,
        text,
      };
      offset += lineLen + 1;
      start = end + 1;
      len = 0;
      parts = [];
    }
    if (start < chunk.length) {
      const tail = chunk.subarray(start);
      parts.push(tail);
      len += tail.length;
    }
  }
  if (len) {
    yield {
      offset,
      length: len,
      nextOffset: offset,
      terminated: false,
      text:
        parts.length === 1
          ? parts[0].toString("utf8")
          : Buffer.concat(parts, len).toString("utf8"),
    };
  }
}
