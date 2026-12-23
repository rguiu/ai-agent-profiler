import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import {
  decodeTrace,
  encodeTrace,
  isCompressedTrace,
  isTraceFile,
  parseTraceLines,
  readTraceEventsSync,
  readTraceTextSync,
} from "./read.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-trace-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  let dir: string | undefined;
  while ((dir = dirs.pop())) rmSync(dir, { recursive: true, force: true });
});

const EVENTS = [
  { type: "request", requestId: "r1" },
  { type: "response", status: 200 },
  { type: "end", requestBytes: 3 },
];

function ndjson(): string {
  return EVENTS.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("trace codecs", () => {
  it("round-trips a plain trace", () => {
    const raw = Buffer.from(ndjson());
    expect(decodeTrace(raw).toString("utf8")).toBe(ndjson());
  });

  it("round-trips gzip-compressed bytes", () => {
    const raw = Buffer.from(ndjson());
    const gz = zlib.gzipSync(raw);
    expect(decodeTrace(gz).equals(raw)).toBe(true);
  });

  it("round-trips zstd-compressed bytes", () => {
    const raw = Buffer.from(ndjson());
    const { data, extension } = encodeTrace(raw, 3);
    expect(extension).toBe(".zst");
    expect(data.subarray(0, 4).toString("hex")).toBe("28b52ffd");
    expect(decodeTrace(data).equals(raw)).toBe(true);
  });

  it("recognises both plain and compressed trace filenames", () => {
    expect(isTraceFile("abc.ndjson")).toBe(true);
    expect(isTraceFile("abc.ndjson.zst")).toBe(true);
    expect(isTraceFile("abc.ndjson.gz")).toBe(true);
    expect(isTraceFile("abc.json")).toBe(false);
    expect(isCompressedTrace("abc.ndjson")).toBe(false);
    expect(isCompressedTrace("abc.ndjson.zst")).toBe(true);
  });

  it("parses blank lines and trailing newline away", () => {
    expect(parseTraceLines(`${JSON.stringify(EVENTS[0])}\n\n`)).toEqual([
      EVENTS[0],
    ]);
    expect(parseTraceLines("")).toEqual([]);
  });
});

describe("reading trace files", () => {
  it("reads a plain and a compressed file identically", () => {
    const dir = tmpDir();
    const raw = ndjson();
    const plain = join(dir, "plain.ndjson");
    const compressed = join(dir, "compressed.ndjson.zst");
    writeFileSync(plain, raw);
    writeFileSync(compressed, encodeTrace(Buffer.from(raw), 3).data);

    expect(readTraceEventsSync(plain)).toEqual(EVENTS);
    expect(readTraceEventsSync(compressed)).toEqual(EVENTS);
    expect(readTraceTextSync(compressed)).toBe(raw);
  });

  it("resolves the sibling file when a recorded path has moved", () => {
    const dir = tmpDir();
    const raw = ndjson();
    const plain = join(dir, "abc.ndjson");
    writeFileSync(plain, raw);

    // A reader holding the pre-compression path after the sweep finished.
    expect(readTraceEventsSync(join(dir, "abc.ndjson.zst"))).toEqual(EVENTS);

    // And the reverse: a stale compressed path after a rollback to plain.
    writeFileSync(
      join(dir, "def.ndjson.zst"),
      encodeTrace(Buffer.from(raw), 3).data,
    );
    expect(readTraceEventsSync(join(dir, "def.ndjson"))).toEqual(EVENTS);
  });

  it("throws ENOENT when no sibling exists", () => {
    const dir = tmpDir();
    expect(() => readTraceEventsSync(join(dir, "gone.ndjson"))).toThrow(
      /ENOENT/,
    );
  });

  it("throws on a truncated compressed trace instead of returning junk", () => {
    const dir = tmpDir();
    const truncated = join(dir, "truncated.ndjson.zst");
    const { data } = encodeTrace(Buffer.from(ndjson().repeat(50)), 3);
    writeFileSync(truncated, data.subarray(0, data.length - 8));
    expect(() => readTraceEventsSync(truncated)).toThrow();
  });
});
