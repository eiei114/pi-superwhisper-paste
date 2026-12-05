import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const sourceUrl = new URL("../extensions/recording-source.ts", import.meta.url);

async function loadRecordingSource() {
  const source = await readFile(sourceUrl, "utf8");
  const compiled = stripTypeScriptTypes(source, { mode: "strip" });

  const tempDir = await mkdtemp(join(tmpdir(), "pi-superwhisper-recording-"));
  const modulePath = join(tempDir, "recording-source.mjs");
  await writeFile(modulePath, compiled, "utf8");

  return {
    module: await import(`${pathToFileURL(modulePath).href}?t=${Date.now()}`),
    cleanup: () => rm(tempDir, { recursive: true, force: true }),
  };
}

/** Creates a temp "recordings" folder and a helper to add recording folders. */
async function makeRecordingsDir() {
  const dir = await mkdtemp(join(tmpdir(), "sw-recordings-"));

  return {
    dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
    async addRecording(id, meta, { raw } = {}) {
      const folder = join(dir, String(id));
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, "meta.json"),
        raw ?? JSON.stringify(meta),
        "utf8",
      );
      return folder;
    },
    async addEmptyRecording(id) {
      const folder = join(dir, String(id));
      await mkdir(folder, { recursive: true });
      return folder;
    },
  };
}

test("highWaterMark is 0 for a missing folder", async () => {
  const { module, cleanup } = await loadRecordingSource();
  try {
    assert.equal(module.highWaterMark(join(tmpdir(), "definitely-not-here-12345")), 0);
  } finally {
    await cleanup();
  }
});

test("highWaterMark counts only numeric directories", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    await rec.addRecording("1793612887", { result: "a" });
    await rec.addRecording("tmp-not-a-timestamp", { result: "b" });
    await writeFile(join(rec.dir, "1793613000"), "stray file", "utf8");
    assert.equal(module.highWaterMark(rec.dir), 1793612887);
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("readRecordingResult reports pending for a missing meta.json", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    await rec.addEmptyRecording("1793612900");
    assert.deepEqual(module.readRecordingResult(rec.dir, "1793612900", 8000), {
      pending: true,
    });
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("readRecordingResult reports pending for a half-written meta.json", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    await rec.addRecording("1793612901", undefined, { raw: '{"result": "unfinished' });
    assert.deepEqual(module.readRecordingResult(rec.dir, "1793612901", 8000), {
      pending: true,
    });
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("readRecordingResult reports pending when result is blank", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    await rec.addRecording("1793612902", { result: "   " });
    assert.deepEqual(module.readRecordingResult(rec.dir, "1793612902", 8000), {
      pending: true,
    });
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("readRecordingResult returns trimmed text", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    await rec.addRecording("1793612903", { result: "  おはようございます。  " });
    assert.deepEqual(module.readRecordingResult(rec.dir, "1793612903", 8000), {
      text: "おはようございます。",
    });
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("readRecordingResult truncates to maxChars", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    await rec.addRecording("1793612904", { result: "abcdefghij" });
    assert.deepEqual(module.readRecordingResult(rec.dir, "1793612904", 4), {
      text: "abcd",
    });
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("readRecordingResult keeps an emoji that ends exactly at the maxChars cut", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    await rec.addRecording("1793612905", { result: "ab😀cd" });
    const out = module.readRecordingResult(rec.dir, "1793612905", 4);
    assert.deepEqual(out, { text: "ab😀" });
    assert.equal(out.text.length, 4);
    assert.equal(out.text.codePointAt(2), 0x1f600);
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("readRecordingResult drops an emoji that straddles the maxChars cut", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    await rec.addRecording("1793612906", { result: "abc😀de" });
    const out = module.readRecordingResult(rec.dir, "1793612906", 4);
    assert.deepEqual(out, { text: "abc" });
    assert.ok(!/[\uD800-\uDBFF]/.test(out.text), "no unpaired high surrogate");
    assert.ok(!out.text.includes("\uFFFD"));
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("readRecordingResult truncation round-trips code points without U+FFFD", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  try {
    const cases = [
      // Emoji ends exactly on the cut.
      { id: "1793612907", result: "ab😀cd", maxChars: 4 },
      // Emoji straddles the cut and is dropped whole.
      { id: "1793612908", result: "abc😀de", maxChars: 4 },
      // Astral characters before the cut are kept whole.
      { id: "1793612909", result: "a😀b🚀c", maxChars: 4 },
      // Not even one astral character fits, so the text truncates to empty.
      { id: "1793612910", result: "😀x", maxChars: 1 },
    ];
    for (const item of cases) {
      await rec.addRecording(item.id, { result: item.result });
    }

    for (const item of cases) {
      const { text } = module.readRecordingResult(rec.dir, item.id, item.maxChars);
      assert.ok(text.length <= item.maxChars, `${item.id} stays within maxChars`);
      assert.ok(!text.includes("\uFFFD"), `${item.id} has no replacement character`);
      assert.ok(
        !/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text),
        `${item.id} has no lone low surrogate`,
      );
      assert.ok(
        !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text),
        `${item.id} has no lone high surrogate`,
      );

      const codePoints = [];
      for (let i = 0; i < text.length; ) {
        const codePoint = text.codePointAt(i);
        codePoints.push(codePoint);
        i += codePoint > 0xffff ? 2 : 1;
      }
      assert.equal(String.fromCodePoint(...codePoints), text, `${item.id} round-trips`);
    }
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("source delivers a new recording once even below a stray numeric file's ID", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];
  const source = module.createRecordingSource({
    dir: rec.dir,
    maxChars: () => 8000,
    onText: (text) => delivered.push(text),
  });

  try {
    await rec.addRecording("1793612887", { result: "history" });
    await writeFile(join(rec.dir, "1793613000"), "stray file", "utf8");

    source.start();
    assert.equal(source.isRunning(), true);

    source.consider("1793612887");
    assert.deepEqual(delivered, []);

    // Use the watch seam directly, without waiting for a real watch event.
    const folder = join(rec.dir, "1793612900");
    mkdirSync(folder);
    writeFileSync(join(folder, "meta.json"), JSON.stringify({ result: "新しい音声" }), "utf8");
    source.consider("1793612900");
    source.consider("1793612900");

    assert.deepEqual(delivered, ["新しい音声"]);
  } finally {
    source.stop();
    await rec.cleanup();
    await cleanup();
  }
});

test("source ignores recordings at or below the high-water mark", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];

  try {
    await rec.addRecording("1793612887", { result: "already here" });

    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
    });
    source.start();

    // Re-reporting history must not resurrect it.
    source.consider("1793612887");
    assert.deepEqual(delivered, []);
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("source delivers each recording exactly once", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
    });
    source.start();

    await rec.addRecording("1793612901", { result: "一度だけ" });
    source.consider("1793612901");
    source.consider("1793612901");
    source.poll();
    source.consider("1793612901");

    assert.deepEqual(delivered, ["一度だけ"]);
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("idle poll finds a recording that fs.watch did not report", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];

  try {
    await rec.addRecording("1793612887", { result: "history" });
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
    });
    source.start();

    await rec.addRecording("1793612950", { result: "watch missed this" });
    // No consider(): only the idle poll's listing can find it.
    source.poll();
    assert.deepEqual(delivered, ["watch missed this"]);

    // A late watch event or another poll must not deliver it again.
    source.consider("1793612950");
    source.poll();
    assert.deepEqual(delivered, ["watch missed this"]);
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("a folder that disappears and then reappears with valid metadata is delivered once", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];
  const logs = [];
  const id = "1793612971";

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
      // A long budget keeps the reappeared meta.json fresh.
      freshMs: 60_000,
      log: (level, message) => logs.push(`${level}:${message}`),
    });
    source.start();

    const folder = await rec.addEmptyRecording(id);
    source.consider(id);
    await rm(folder, { recursive: true, force: true });
    // Polling sees the vanished folder and gives it up as "folder gone".
    source.poll();
    assert.ok(
      logs.some((line) => line.startsWith(`debug:give up on recording ${id} (folder gone)`)),
      `expected a folder-gone give-up, got ${JSON.stringify(logs)}`,
    );
    assert.deepEqual(delivered, []);

    // Superwhisper recreates the folder for the same id after a retry; the
    // give-up must not have poisoned the id. Poll only - no consider(), so the
    // idle listing alone has to find it.
    await rec.addRecording(id, { result: "retried after a cancel" });
    source.poll();

    assert.deepEqual(delivered, ["retried after a cancel"]);

    // Neither a late watch event nor another listing may deliver it twice.
    source.consider(id);
    source.poll();
    assert.deepEqual(delivered, ["retried after a cancel"]);
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("a give-up followed by a brand-new folder in the same instant is discovered without waiting for an idle tick", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];
  const logs = [];

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
      // A 60 s idle cadence: only the same-tick listing can find the new folder
      // before this test finishes.
      pollMs: 60_000,
      hotPollMs: 25,
      log: (level, message) => logs.push(`${level}:${message}`),
    });
    source.start();

    // Everything below runs in ONE synchronous turn, with no `await` in
    // between: fs.watch callbacks cannot run until the turn ends, so the
    // listing inside poll() is the only path that can find the new folder.
    // With an `await` between creating the folder and polling, fs.watch's
    // event-driven consider() delivers it first and this assertion would hold
    // even if the same-tick listing were removed.

    // fs.watch announces a cancelled recording: the folder is announced, then
    // removed before its meta.json ever lands, which drives the hot cadence.
    const cancelled = join(rec.dir, "1793612972");
    mkdirSync(cancelled);
    source.consider("1793612972");
    rmSync(cancelled, { recursive: true, force: true });

    // A second dictation lands in the same instant. fs.watch coalesced or
    // dropped its event, so only a listing can find it.
    const fresh = join(rec.dir, "1793612973");
    mkdirSync(fresh);
    writeFileSync(
      join(fresh, "meta.json"),
      JSON.stringify({ result: "second dictation" }),
      "utf8",
    );

    // One poll pass: the give-up empties pending, and the same tick lists.
    source.poll();
    // Stop first so a regression fails fast instead of leaving the 60 s poller
    // holding the process open.
    source.stop();

    assert.ok(
      logs.some((line) => line.startsWith("debug:give up on recording 1793612972 (folder gone)")),
      `expected a folder-gone give-up, got ${JSON.stringify(logs)}`,
    );
    assert.deepEqual(
      delivered,
      ["second dictation"],
      "the new folder must be found in the give-up tick, not 60s later",
    );
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("a numeric file present at startup does not block polling for new recordings", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];
  const source = module.createRecordingSource({
    dir: rec.dir,
    maxChars: () => 8000,
    onText: (text) => delivered.push(text),
  });

  try {
    await rec.addRecording("100", { result: "history" });
    await writeFile(join(rec.dir, "200"), "stray file", "utf8");

    // Keep startup, writes and polls in the same turn: no watch callback can run.
    source.start();
    source.poll();
    assert.deepEqual(delivered, []);

    const folder = join(rec.dir, "300");
    mkdirSync(folder);
    writeFileSync(join(folder, "meta.json"), JSON.stringify({ result: "new speech" }), "utf8");
    source.poll();
    assert.deepEqual(delivered, ["new speech"]);

    source.poll();
    assert.deepEqual(delivered, ["new speech"]);
  } finally {
    source.stop();
    await rec.cleanup();
    await cleanup();
  }
});

test("a removed recording folder leaves pending and the idle listing resumes", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];
  const logs = [];

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
      log: (_level, message) => logs.push(message),
    });
    source.start();

    const folder = await rec.addEmptyRecording("1793612960");
    source.consider("1793612960");
    await rm(folder, { recursive: true, force: true });
    // The vanished folder is dropped, so the source returns to the idle cadence.
    source.poll();
    assert.ok(
      logs.some((message) => message.includes("give up on recording 1793612960 (folder gone)")),
      `expected the vanished folder to be dropped, got ${JSON.stringify(logs)}`,
    );

    await rec.addRecording("1793612970", { result: "after a cancelled recording" });
    source.poll();

    assert.deepEqual(delivered, ["after a cancelled recording"]);
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("source waits for a late meta.json and then delivers once", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
      freshMs: 60_000,
    });
    source.start();

    // Folder announced before its meta.json exists, as fs.watch does.
    await rec.addEmptyRecording("1793612902");
    source.consider("1793612902");
    assert.deepEqual(delivered, []);

    await rec.addRecording("1793612902", { result: "遅れて届いた" });
    source.poll();

    assert.deepEqual(delivered, ["遅れて届いた"]);
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("source keeps unsupported metadata pending and delivers once after it becomes valid", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];
  const id = "1793612903";
  const source = module.createRecordingSource({
    dir: rec.dir,
    maxChars: () => 8000,
    onText: (text) => delivered.push(text),
  });

  try {
    source.start();
    // Keep the writes and polls in the same turn so recovery cannot depend on fs.watch.
    const folder = join(rec.dir, id);
    mkdirSync(folder);
    const metaPath = join(folder, "meta.json");
    writeFileSync(metaPath, "null", "utf8");
    source.consider(id);
    source.poll();
    assert.deepEqual(delivered, []);

    for (const meta of ["transcript", 42, true, [{ result: "not metadata" }]]) {
      writeFileSync(metaPath, JSON.stringify(meta), "utf8");
      source.poll();
      assert.deepEqual(delivered, []);
    }

    writeFileSync(metaPath, JSON.stringify({ result: "  ready  " }), "utf8");
    source.poll();
    assert.deepEqual(delivered, ["ready"]);

    source.consider(id);
    source.poll();
    assert.deepEqual(delivered, ["ready"]);
  } finally {
    source.stop();
    await rec.cleanup();
    await cleanup();
  }
});

test("source gives up on a recording whose result never arrives", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];
  const logs = [];

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
      // A negative budget makes every recording stale on sight, so the give-up
      // branch runs without waiting out a real timeout.
      freshMs: -60_000,
      log: (level, message) => logs.push(`${level}:${message}`),
    });
    source.start();

    await rec.addEmptyRecording("1793612903");
    source.consider("1793612903");
    source.poll();

    assert.deepEqual(delivered, []);
    assert.ok(
      logs.some((line) => line.startsWith("debug:give up on recording 1793612903")),
      `expected a give-up log, got ${JSON.stringify(logs)}`,
    );
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("source ignores a stale recording that still has text", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];

  try {
    await rec.addRecording("1793612903", { result: "history floor" });

    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
      // Negative budget: a file that exists but is old must not be pasted, even
      // though it has text, because it is history rather than new speech.
      freshMs: -60_000,
    });
    source.start();
    // Above the high-water mark, so only the freshness check can reject it.
    await rec.addRecording("1793612904", { result: "古い録音" });
    source.consider("1793612904");

    assert.deepEqual(delivered, []);
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("source does not start when the recordings folder is missing", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const logs = [];

  try {
    const source = module.createRecordingSource({
      dir: join(tmpdir(), "definitely-not-here-67890"),
      maxChars: () => 8000,
      onText: () => {},
      log: (level, message) => logs.push(`${level}:${message}`),
    });
    source.start();

    assert.equal(source.isRunning(), false);
    assert.ok(
      logs.some((line) => line.startsWith("warn:recordings folder unavailable")),
      `expected an unavailable warning, got ${JSON.stringify(logs)}`,
    );
  } finally {
    await cleanup();
  }
});

test("stop is idempotent and clears running state", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: () => {},
    });

    source.stop();
    assert.equal(source.isRunning(), false);

    source.start();
    assert.equal(source.isRunning(), true);

    source.stop();
    source.stop();
    assert.equal(source.isRunning(), false);
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("consider before start is a no-op", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const delivered = [];

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: (text) => delivered.push(text),
    });

    await rec.addRecording("1793612906", { result: "早すぎる" });
    source.consider("1793612906");

    assert.deepEqual(delivered, []);
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});

test("a throwing onText does not break the source", async () => {
  const { module, cleanup } = await loadRecordingSource();
  const rec = await makeRecordingsDir();
  const logs = [];
  let calls = 0;

  try {
    const source = module.createRecordingSource({
      dir: rec.dir,
      maxChars: () => 8000,
      onText: () => {
        calls += 1;
        throw new Error("editor went away");
      },
      log: (level, message) => logs.push(`${level}:${message}`),
    });
    source.start();

    await rec.addRecording("1793612907", { result: "失敗しても続く" });
    source.consider("1793612907");

    assert.equal(calls, 1);
    assert.equal(source.isRunning(), true);
    assert.ok(
      logs.some((line) => line.startsWith("error:onText failed")),
      `expected an error log, got ${JSON.stringify(logs)}`,
    );
    source.stop();
  } finally {
    await rec.cleanup();
    await cleanup();
  }
});
