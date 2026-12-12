import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

export function readBoundedFile(path: string, maxBytes: number, limitMessage: string): Buffer {
  if (!lstatSync(path).isFile()) throw new Error("expected a regular file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("expected a regular file");
    if (info.size > maxBytes) throw new Error(limitMessage);
    const buffer = Buffer.alloc(Math.min(info.size + 1, maxBytes + 1));
    let used = 0;
    while (used < buffer.length) {
      const size = readSync(fd, buffer, used, buffer.length - used, null);
      if (size === 0) return buffer.subarray(0, used);
      used += size;
    }
    if (used > maxBytes) throw new Error(limitMessage);
    throw new Error("file grew while being read; retry once it is stable");
  } finally {
    closeSync(fd);
  }
}
