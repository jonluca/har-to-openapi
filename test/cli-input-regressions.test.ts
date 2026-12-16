import { link, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { runCli } from "../src/cli.js";

const capture = (name = "Ada") =>
  JSON.stringify({
    log: {
      version: "1.2",
      creator: { name: "cli-input-test", version: "1" },
      entries: [
        {
          request: { method: "GET", url: "https://api.example.com/users", headers: [], queryString: [] },
          response: {
            status: 200,
            statusText: "OK",
            headers: [],
            content: { mimeType: "application/json", text: JSON.stringify({ name }) },
          },
        },
      ],
    },
  });

const harness = (config = "{}") => ({
  cwd: "/workspace",
  stdinIsTTY: true,
  readTextFile: vi.fn(async (filePath: string) => (filePath.endsWith("config.json") ? config : capture())),
  stdout: vi.fn(),
  stderr: vi.fn(),
  ensureDir: vi.fn(async () => undefined),
  writeTextFile: vi.fn<(file: string, contents: string) => Promise<void>>(async () => undefined),
});

const tempCapture = async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "har-to-openapi-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "capture.har"), capture());
  return { cwd, stdout: vi.fn(), stderr: vi.fn() };
};

describe("CLI input regressions", () => {
  test.each(["capture.har", "-"])("accepts a UTF-8 byte order mark in %s", async (input) => {
    const io = harness();
    const contents = "\uFEFF" + capture();
    io.readTextFile.mockResolvedValue(contents);
    expect(await runCli([input, "--format", "json"], { ...io, readStdin: async () => contents })).toBe(0);
    expect(JSON.parse(io.stdout.mock.calls[0][0]).paths["/users"].get).toBeDefined();
  });

  test.each([
    ["capture.har", "--output", "./capture.har"],
    ["capture.har", "--report", "./capture.har"],
    ["capture.har", "--config", "config.json", "--output", "config.json"],
    ["capture.har", "--overlay", "overlay.json", "--report", "overlay.json"],
    ["api.example.com.json", "--multi-spec", "--format", "json", "--output-dir", "."],
  ])("prevents writes over source files with %j", async (...args: string[]) => {
    const io = harness();
    expect(await runCli(args, io)).toBe(1);
    expect(io.stderr).toHaveBeenCalledWith(expect.stringContaining("overwrite"));
    expect(io.writeTextFile).not.toHaveBeenCalled();
    expect(io.stdout).not.toHaveBeenCalled();
  });

  test("normalizes absolute paths when checking report and output collisions", async () => {
    const io = harness();
    const report = `${path.resolve(io.cwd)}/subdir/../openapi.json`;
    expect(await runCli(["capture.har", "--report", report, "--output", "openapi.json"], io)).toBe(1);
    expect(io.writeTextFile).not.toHaveBeenCalled();
  });

  test("protects a capture reached through a symlinked directory", async () => {
    const io = await tempCapture();
    await symlink(io.cwd, path.join(io.cwd, "alias"), "junction");
    expect(await runCli(["capture.har", "--report", "alias/capture.har"], io)).toBe(1);
    expect(await readFile(path.join(io.cwd, "capture.har"), "utf8")).toBe(capture());
  });

  test("protects a capture hard-linked to a multi-spec destination", async () => {
    const io = await tempCapture();
    const source = path.join(io.cwd, "capture.har");
    await link(source, path.join(io.cwd, "api.example.com.yaml"));
    expect(await runCli(["capture.har", "--multi-spec", "--output-dir", "."], io)).toBe(1);
    expect(await readFile(source, "utf8")).toBe(capture());
  });

  test("checks hard links between report and output before writing either", async () => {
    const io = await tempCapture();
    const output = path.join(io.cwd, "output.json");
    await writeFile(output, "original");
    await link(output, path.join(io.cwd, "report.json"));
    expect(await runCli(["capture.har", "--output", "output.json", "--report", "report.json"], io)).toBe(1);
    expect(await readFile(output, "utf8")).toBe("original");
  });

  test("checks aliases between generated spec files before writing either", async () => {
    const io = await tempCapture();
    await writeFile(path.join(io.cwd, "other.har"), capture().replace("api.example.com", "other.example.com"));
    const output = path.join(io.cwd, "api.example.com.yaml");
    await writeFile(output, "original");
    await link(output, path.join(io.cwd, "other.example.com.yaml"));
    expect(await runCli(["capture.har", "other.har", "--multi-spec", "--output-dir", "."], io)).toBe(1);
    expect(await readFile(output, "utf8")).toBe("original");
  });

  test("checks new report and output files using the filesystem's case sensitivity", async () => {
    const io = await tempCapture();
    const insensitive = await stat(path.join(io.cwd, "CAPTURE.HAR")).then(
      () => true,
      () => false,
    );
    const code = await runCli(["capture.har", "-f", "json", "-o", "output.json", "--report", "OUTPUT.JSON"], io);
    expect(code).toBe(insensitive ? 1 : 0);
    expect(JSON.parse(await readFile(path.join(io.cwd, "output.json"), "utf8"))).toHaveProperty("openapi");
  });

  test("keeps the entire stderr stream valid JSON on strict failure with logging enabled", async () => {
    const io = harness();
    io.readTextFile.mockResolvedValue(JSON.stringify({ log: { entries: [] } }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runCli(["capture.har", "--strict", "--log-errors", "--report", "-"], io)).toBe(1);
      expect(log).not.toHaveBeenCalled();
      expect(JSON.parse(io.stderr.mock.calls.flat().join("")).diagnostics).toContainEqual(
        expect.objectContaining({ code: "no-specs" }),
      );
    } finally {
      log.mockRestore();
    }
  });

  test("reports output failures in the stderr JSON report", async () => {
    const io = harness();
    io.writeTextFile.mockRejectedValue(new Error("Write failed"));
    expect(await runCli(["capture.har", "--report", "-", "--output", "openapi.json"], io)).toBe(1);
    expect(JSON.parse(io.stderr.mock.calls.flat().join("")).diagnostics).toContainEqual(
      expect.objectContaining({ level: "error", message: "Write failed" }),
    );
  });

  test.each(["config", "overlay"])("reports malformed --%s without quoting its contents", async (kind) => {
    const io = harness();
    io.readTextFile.mockImplementation(async (file) => (file.endsWith(".yaml") ? "redact: [private-value" : capture()));
    expect(await runCli(["capture.har", `--${kind}`, "broken.yaml", "--report", "-"], io)).toBe(1);
    const stderr = io.stderr.mock.calls.flat().join("");
    expect(JSON.parse(stderr)).toMatchObject({
      inputCount: 1,
      processedEntries: 0,
      diagnostics: [{ level: "error", code: `invalid-${kind}` }],
    });
    expect(stderr).not.toContain("private-value");
    expect(io.stdout).not.toHaveBeenCalled();
  });

  test("writes a JSON report if an overlay cannot be read", async () => {
    const io = harness();
    io.readTextFile.mockResolvedValueOnce(capture()).mockRejectedValueOnce(new Error("Private read error"));
    expect(await runCli(["capture.har", "--overlay", "missing.yaml", "--report", "report.json"], io)).toBe(1);
    expect(io.writeTextFile).toHaveBeenCalledTimes(1);
    expect(JSON.parse(io.writeTextFile.mock.calls[0][1]).diagnostics).toMatchObject([{ code: "overlay-read-failed" }]);
    expect(io.stdout).not.toHaveBeenCalled();
  });

  test("preserves UTF-8 characters split across stdin chunks", async () => {
    const name = "Café 🌍";
    const input = Buffer.from(capture(name));
    const chunks = Readable.from(Array.from(input, (byte) => Buffer.from([byte])));
    const stdin = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockImplementation(() => chunks[Symbol.asyncIterator]());
    const io = harness();
    try {
      expect(await runCli(["-", "--format", "json"], io)).toBe(0);
      const spec = JSON.parse(io.stdout.mock.calls[0][0]);
      expect(spec.paths["/users"].get.responses[200].content["application/json"].example).toEqual({ name });
    } finally {
      stdin.mockRestore();
      chunks.destroy();
    }
  });

  test("rejects an output directory without multi-spec mode", async () => {
    const io = harness();
    expect(await runCli(["capture.har", "--output-dir", "generated"], io)).toBe(1);
    expect(io.stderr).toHaveBeenCalledWith(expect.stringContaining("--output-dir requires --multi-spec"));
    expect(io.stdout).not.toHaveBeenCalled();
    expect(io.readTextFile).not.toHaveBeenCalled();
  });

  test.each(["--toString", "--constructor", "--__proto__", "--no-toString", "--no-constructor", "--no-__proto__"])(
    "rejects inherited object properties as flags: %s",
    async (flag) => {
      const io = harness();
      expect(await runCli(["capture.har", flag], io)).toBe(1);
      expect(io.stderr).toHaveBeenCalledWith(expect.stringContaining(`Unknown option "${flag}"`));
      expect(io.stdout).not.toHaveBeenCalled();
      expect(io.readTextFile).not.toHaveBeenCalled();
    },
  );

  test.each([
    { urlFilter: {} },
    { urlFilter: true },
    { tags: "users" },
    { tags: [42] },
    { tags: [["users", 42]] },
    { tags: [[]] },
    { tags: [["users", "Users", "extra"]] },
  ])("reports malformed filtering or tagging configuration before processing entries: %j", async (config) => {
    const io = harness(JSON.stringify(config));
    expect(await runCli(["capture.har", "--config", "config.json", "--report", "-"], io)).toBe(1);
    expect(io.stdout).not.toHaveBeenCalled();
    const report = JSON.parse(io.stderr.mock.calls.flat().join(""));
    expect(report.processedEntries).toBe(0);
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        level: "error",
        code: "invalid-config",
        message: expect.stringContaining(Object.keys(config)[0]),
      }),
    ]);
  });
});
