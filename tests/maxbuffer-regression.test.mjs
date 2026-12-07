import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripTypeScriptTypes, syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { promisify } from "node:util";

import { loadExtensionModule } from "./helpers/load-extension.mjs";
import { isPowerShellProbeArgs } from "./helpers/powershell-probe.mjs";

const extensionUrl = new URL("../extensions/index.ts", import.meta.url);

async function importExtensionFromTypeScript() {
  return loadExtensionModule({ prefix: "pi-superwhisper-paste-maxbuffer" });
}

function createPiHarness() {
  const handlers = new Map();
  return {
    pi: {
      registerCommand() {},
      on(eventName, handler) {
        handlers.set(eventName, handler);
      },
    },
    handler(eventName) {
      const handler = handlers.get(eventName);
      assert.equal(typeof handler, "function", `missing handler for ${eventName}`);
      return handler;
    },
  };
}

/**
 * Pi harness that records the status bar and the pasted text, so a test can
 * assert what the user actually sees instead of which branch ran.
 */
function createClipboardHarness() {
  const statuses = [];
  const pasted = [];
  const bridge = createPiHarness();
  const ctx = {
    hasUI: true,
    ui: {
      setStatus(_key, value) {
        statuses.push(value);
      },
      notify() {},
      onTerminalInput() {
        return () => {};
      },
      pasteToEditor(text) {
        pasted.push(text);
      },
      getEditorText() {
        return pasted.join("");
      },
    },
  };

  return {
    ...bridge,
    ctx,
    statuses,
    pasted,
    /** Every status the session wrote, including ones already overwritten. */
    statusHistory() {
      return statuses.filter((value) => typeof value === "string");
    },
    lastStatus() {
      return statuses.at(-1);
    },
  };
}

function clipboardResult(text, owner = "Superwhisper") {
  return JSON.stringify({
    text,
    ownerProcessName: owner,
    ownerProcessPath: `C:\\Program Files\\Superwhisper\\${owner}.exe`,
  });
}

async function waitFor(predicate, message, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), message);
}

test("regression: a failed clipboard read is reported in the status and polling recovers", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalTemp = new Map(["TMP", "TEMP", "TMPDIR"].map((key) => [key, process.env[key]]));
  const originalEnv = new Map(
    ["PI_SUPERWHISPER_PASTE", "PI_SUPERWHISPER_PASTE_SOURCE", "PI_SUPERWHISPER_PASTE_INTERVAL_MS"].map(
      (key) => [key, process.env[key]],
    ),
  );
  const tempModules = [];
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-superwhisper-paste-readfail-"));
  const harness = createClipboardHarness();
  const readError = new Error("clipboard read failed: PowerShell timed out");
  // `baseline` seeds the bridge, `paste` proves a healthy paste, `fail` makes
  // every clipboard read fail, `recover` proves polling continues afterwards.
  let phase = "baseline";
  let sessionStarted = false;

  const respond = () => {
    if (phase === "fail") return { error: readError };
    if (phase === "paste") return { stdout: clipboardResult("seeded dictation") };
    if (phase === "recover") return { stdout: clipboardResult("dictated after read failure") };
    return { stdout: clipboardResult("startup baseline") };
  };

  const execFileMock = (_file, _args, _options, callback) => {
    const next = respond();
    queueMicrotask(() => {
      if (next.error) callback(next.error);
      else callback(null, next.stdout, "");
    });
    return { kill() {} };
  };
  // The extension awaits the promisified `execFile`, so the promisified form
  // delegates to the callback mock: a callback error then really reaches the
  // extension as a rejection, and the failure shape is covered both ways.
  execFileMock[promisify.custom] = (_file, _args, _options) =>
    new Promise((resolve, reject) => {
      execFileMock(_file, _args, _options, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    });

  childProcess.execFile = execFileMock;
  syncBuiltinESMExports();
  // Swallow only the extension's terminal escape writes. The node:test runner
  // reports through this stream, and dropping its frames can hang the run.
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === "string" && chunk.startsWith("[") ? true : originalWrite.call(process.stdout, chunk, ...rest);
  process.env.PI_SUPERWHISPER_PASTE = "on";
  // These cases assert clipboard behaviour specifically, so pin the source
  // rather than letting `auto` prefer the recordings path on this machine.
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "20";
  process.env.TMP = tempRoot;
  process.env.TEMP = tempRoot;
  process.env.TMPDIR = tempRoot;

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    imported.module.default(harness.pi);

    await assert.doesNotReject(
      harness.handler("session_start")({}, harness.ctx),
      "a missing clipboard snapshot must not abort Pi session startup",
    );
    sessionStarted = true;

    phase = "paste";
    await waitFor(() => harness.pasted.length === 1, "expected a paste before the failing read");
    assert.deepEqual(harness.pasted, ["seeded dictation"]);
    assert.ok(
      harness.statusHistory().some((value) => value.includes("chars")),
      "expected a healthy paste summary before the failure",
    );

    phase = "fail";
    await waitFor(
      () => harness.statusHistory().some((value) => value.includes("clipboard read failed")),
      "a failed clipboard read must be reported in the status bar",
    );
    const failureStatus = harness
      .statusHistory()
      .find((value) => value.includes("clipboard read failed"));
    assert.ok(failureStatus, "expected a clipboard read failed status");
    assert.ok(
      !failureStatus.includes("chars"),
      `the failure status must not show a previous paste summary: ${failureStatus}`,
    );

    phase = "recover";
    await waitFor(
      () => harness.pasted.length === 2,
      "the bridge must keep polling and paste the next successful clipboard read",
    );
    assert.deepEqual(harness.pasted, ["seeded dictation", "dictated after read failure"]);
  } finally {
    try {
      if (sessionStarted) await harness.handler("session_shutdown")();
    } finally {
      childProcess.execFile = originalExecFile;
      syncBuiltinESMExports();
      process.stdout.write = originalWrite;

      for (const [key, value] of originalEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      for (const [key, value] of originalTemp) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
});

test("regression: an empty clipboard keeps the silent baseline instead of a read failure", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalTemp = new Map(["TMP", "TEMP", "TMPDIR"].map((key) => [key, process.env[key]]));
  const originalEnv = new Map(
    ["PI_SUPERWHISPER_PASTE", "PI_SUPERWHISPER_PASTE_SOURCE", "PI_SUPERWHISPER_PASTE_INTERVAL_MS"].map(
      (key) => [key, process.env[key]],
    ),
  );
  const tempModules = [];
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-superwhisper-paste-empty-"));
  const harness = createClipboardHarness();
  // `null` is what the PowerShell reader emits when the clipboard holds no text.
  let phase = "baseline";
  let reads = 0;
  let sessionStarted = false;

  const respond = () => {
    reads += 1;
    if (phase === "empty") return { stdout: clipboardResult(null) };
    return { stdout: clipboardResult("startup baseline") };
  };

  const execFileMock = (_file, _args, _options, callback) => {
    const next = respond();
    queueMicrotask(() => callback(null, next.stdout, ""));
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async () => ({ stdout: respond().stdout, stderr: "" });

  childProcess.execFile = execFileMock;
  syncBuiltinESMExports();
  // Swallow only the extension's terminal escape writes. The node:test runner
  // reports through this stream, and dropping its frames can hang the run.
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === "string" && chunk.startsWith("[") ? true : originalWrite.call(process.stdout, chunk, ...rest);
  process.env.PI_SUPERWHISPER_PASTE = "on";
  // These cases assert clipboard behaviour specifically, so pin the source
  // rather than letting `auto` prefer the recordings path on this machine.
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "20";
  process.env.TMP = tempRoot;
  process.env.TEMP = tempRoot;
  process.env.TMPDIR = tempRoot;

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    imported.module.default(harness.pi);

    await assert.doesNotReject(
      harness.handler("session_start")({}, harness.ctx),
      "an empty clipboard must not abort Pi session startup",
    );
    sessionStarted = true;

    phase = "empty";
    const readsBeforeWait = reads;
    await waitFor(
      () => reads >= readsBeforeWait + 3,
      "expected polling to keep reading an empty clipboard",
    );

    assert.ok(
      !harness.statusHistory().some((value) => value.includes("clipboard read failed")),
      "an empty clipboard must not be reported as a failed read",
    );
    assert.deepEqual(harness.pasted, [], "an empty clipboard must not paste anything");
  } finally {
    try {
      if (sessionStarted) await harness.handler("session_shutdown")();
    } finally {
      childProcess.execFile = originalExecFile;
      syncBuiltinESMExports();
      process.stdout.write = originalWrite;

      for (const [key, value] of originalEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      for (const [key, value] of originalTemp) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
});

test("regression: a successful read clears the read-failure status without re-pasting", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalTemp = new Map(["TMP", "TEMP", "TMPDIR"].map((key) => [key, process.env[key]]));
  const originalEnv = new Map(
    ["PI_SUPERWHISPER_PASTE", "PI_SUPERWHISPER_PASTE_SOURCE", "PI_SUPERWHISPER_PASTE_INTERVAL_MS"].map(
      (key) => [key, process.env[key]],
    ),
  );
  const tempModules = [];
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-superwhisper-paste-recover-json"));
  const harness = createClipboardHarness();
  const readError = new Error("clipboard read failed: PowerShell timed out");
  // `baseline` seeds startPolling, `paste` proves a healthy paste, `fail` makes
  // reads fail, `same`/`empty` are the recovery shapes that must retract the
  // failure summary, and `fresh` proves later dictation still lands once.
  let phase = "baseline";
  let sessionStarted = false;

  const respond = () => {
    if (phase === "fail") return { error: readError };
    if (phase === "paste" || phase === "same") return { stdout: clipboardResult("seeded dictation") };
    if (phase === "empty") return { stdout: clipboardResult(null) };
    if (phase === "fresh") return { stdout: clipboardResult("dictated after recovery") };
    return { stdout: clipboardResult("startup baseline") };
  };

  const execFileMock = (_file, _args, _options, callback) => {
    const next = respond();
    queueMicrotask(() => {
      if (next.error) callback(next.error);
      else callback(null, next.stdout, "");
    });
    return { kill() {} };
  };
  execFileMock[promisify.custom] = (_file, _args, _options) =>
    new Promise((resolve, reject) => {
      execFileMock(_file, _args, _options, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    });

  childProcess.execFile = execFileMock;
  syncBuiltinESMExports();
  // Swallow only the extension's terminal escape writes. The node:test runner
  // reports through this stream, and dropping its frames can hang the run.
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === "string" && chunk.startsWith("\u001b") ? true : originalWrite.call(process.stdout, chunk, ...rest);
  process.env.PI_SUPERWHISPER_PASTE = "on";
  // These cases assert clipboard behaviour specifically, so pin the source
  // rather than letting `auto` prefer the recordings path on this machine.
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "20";
  process.env.TMP = tempRoot;
  process.env.TEMP = tempRoot;
  process.env.TMPDIR = tempRoot;

  /** Every read since `from` polled until a status without the failure appears. */
  const waitForHealthyStatus = async (message) => {
    await waitFor(
      () => !String(harness.lastStatus() ?? "").includes("clipboard read failed"),
      message,
    );
    return harness.lastStatus();
  };

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    imported.module.default(harness.pi);

    await assert.doesNotReject(
      harness.handler("session_start")({}, harness.ctx),
      "a missing clipboard snapshot must not abort Pi session startup",
    );
    sessionStarted = true;

    phase = "paste";
    await waitFor(() => harness.pasted.length === 1, "expected a paste before the failing read");
    assert.deepEqual(harness.pasted, ["seeded dictation"]);

    // A failed read is still reported before the recovery shapes below.
    phase = "fail";
    await waitFor(
      () => String(harness.lastStatus() ?? "").includes("clipboard read failed"),
      "a failed clipboard read must be reported in the status bar",
    );

    // The same text arriving after a failure must clear the failure summary
    // without pasting again: the duplicate-text guard stays intact.
    phase = "same";
    const sameTextStatus = await waitForHealthyStatus(
      "a successful read returning the previous text must clear the read-failure status",
    );
    assert.ok(
      sameTextStatus.includes("clipboard active"),
      `expected a healthy active status after recovery: ${sameTextStatus}`,
    );
    assert.deepEqual(harness.pasted, ["seeded dictation"], "recovery must not re-paste the same text");

    // An empty clipboard after a failure is a successful read too: silent.
    phase = "fail";
    await waitFor(
      () => String(harness.lastStatus() ?? "").includes("clipboard read failed"),
      "a second failed read must be reported again",
    );
    phase = "empty";
    const emptyStatus = await waitForHealthyStatus(
      "an empty clipboard after a failure must clear the read-failure status",
    );
    assert.deepEqual(harness.pasted, ["seeded dictation"], "an empty clipboard must not paste anything");
    assert.ok(
      !String(emptyStatus).includes("clipboard read failed"),
      `an empty clipboard must not keep the failure summary: ${emptyStatus}`,
    );

    // Polling still pastes genuinely new text exactly once after recovery.
    phase = "fresh";
    await waitFor(
      () => harness.pasted.length === 2,
      "the bridge must paste new text after recovery",
    );
    assert.deepEqual(harness.pasted, ["seeded dictation", "dictated after recovery"]);
  } finally {
    try {
      if (sessionStarted) await harness.handler("session_shutdown")();
    } finally {
      childProcess.execFile = originalExecFile;
      syncBuiltinESMExports();
      process.stdout.write = originalWrite;

      for (const [key, value] of originalEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      for (const [key, value] of originalTemp) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
});

test("regression: oversized clipboard stdout does not break session_start", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalMode = process.env.PI_SUPERWHISPER_PASTE;
  const tempModules = [];

  const maxBufferError = new Error("stdout maxBuffer length exceeded");
  maxBufferError.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

  const execFileMock = (_file, _args, _options, callback) => {
    queueMicrotask(() => callback(maxBufferError));
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async () => {
    throw maxBufferError;
  };

  childProcess.execFile = execFileMock;
  syncBuiltinESMExports();
  // Swallow only the extension's terminal escape writes. The node:test runner
  // reports through this stream, and dropping its frames can hang the run.
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === "string" && chunk.startsWith("[") ? true : originalWrite.call(process.stdout, chunk, ...rest);
  process.env.PI_SUPERWHISPER_PASTE = "on";
  // These cases assert clipboard behaviour specifically, so pin the source
  // rather than letting `auto` prefer the recordings path on this machine.
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    const superwhisperPaste = imported.module.default;

    const harness = createPiHarness();
    superwhisperPaste(harness.pi);

    const ctx = {
      hasUI: true,
      ui: {
        setStatus() {},
        notify() {},
        onTerminalInput() {
          return () => {};
        },
        pasteToEditor() {},
        getEditorText() {
          return "";
        },
      },
    };

    await assert.doesNotReject(async () => {
      await harness.handler("session_start")({}, ctx);
      await harness.handler("session_shutdown")();
    });
  } finally {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    process.stdout.write = originalWrite;

    if (originalMode === undefined) delete process.env.PI_SUPERWHISPER_PASTE;
    else process.env.PI_SUPERWHISPER_PASTE = originalMode;

    await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
  }
});

test("regression: malformed clipboard JSON does not stop startup or later polling", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalMode = process.env.PI_SUPERWHISPER_PASTE;
  const originalInterval = process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS;
  const originalSource = process.env.PI_SUPERWHISPER_PASTE_SOURCE;
  const originalTemp = new Map(["TMP", "TEMP", "TMPDIR"].map((key) => [key, process.env[key]]));
  const tempModules = [];
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-superwhisper-paste-malformed-"));
  const pasted = [];
  let reads = 0;
  let harness;
  let sessionStarted = false;

  const stdoutForRead = () => {
    reads += 1;
    if (reads === 1) return "not-json";
    if (reads === 2) {
      return JSON.stringify({
        text: "clipboard baseline",
        ownerProcessName: "Superwhisper",
        ownerProcessPath: "C:\\Program Files\\Superwhisper\\Superwhisper.exe",
      });
    }
    return JSON.stringify({
      text: "dictated after malformed output",
      ownerProcessName: "Superwhisper",
      ownerProcessPath: "C:\\Program Files\\Superwhisper\\Superwhisper.exe",
    });
  };
  const execFileMock = (_file, args, _options, callback) => {
    // The capability probe is not a clipboard read, so it must not consume a
    // slot of this test's read sequence.
    if (isPowerShellProbeArgs(args)) {
      queueMicrotask(() => callback(null, "", ""));
      return { kill() {} };
    }
    queueMicrotask(() => callback(null, stdoutForRead(), ""));
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async (_file, args) =>
    isPowerShellProbeArgs(args)
      ? { stdout: "", stderr: "" }
      : { stdout: stdoutForRead(), stderr: "" };

  childProcess.execFile = execFileMock;
  syncBuiltinESMExports();
  // Swallow only the extension's terminal escape writes. The node:test runner
  // reports through this stream, and dropping its frames can hang the run.
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === "string" && chunk.startsWith("[") ? true : originalWrite.call(process.stdout, chunk, ...rest);
  process.env.PI_SUPERWHISPER_PASTE = "on";
  // These cases assert clipboard behaviour specifically, so pin the source
  // rather than letting `auto` prefer the recordings path on this machine.
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "20";
  process.env.TMP = tempRoot;
  process.env.TEMP = tempRoot;
  process.env.TMPDIR = tempRoot;

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    harness = createPiHarness();
    imported.module.default(harness.pi);

    const ctx = {
      hasUI: true,
      ui: {
        setStatus() {},
        notify() {},
        onTerminalInput() {
          return () => {};
        },
        pasteToEditor(text) {
          pasted.push(text);
        },
        getEditorText() {
          return pasted.join("");
        },
      },
    };

    await assert.doesNotReject(
      harness.handler("session_start")({}, ctx),
      "malformed PowerShell JSON must not abort Pi session startup",
    );
    sessionStarted = true;

    const deadline = Date.now() + 1000;
    while (pasted.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.ok(reads >= 3, "expected startup, baseline refresh, and a later clipboard poll");
    assert.deepEqual(pasted, ["dictated after malformed output"]);
  } finally {
    try {
      if (sessionStarted) await harness.handler("session_shutdown")();
    } finally {
      childProcess.execFile = originalExecFile;
      syncBuiltinESMExports();
      process.stdout.write = originalWrite;

      if (originalMode === undefined) delete process.env.PI_SUPERWHISPER_PASTE;
      else process.env.PI_SUPERWHISPER_PASTE = originalMode;

      if (originalInterval === undefined) delete process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS;
      else process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = originalInterval;

      if (originalSource === undefined) delete process.env.PI_SUPERWHISPER_PASTE_SOURCE;
      else process.env.PI_SUPERWHISPER_PASTE_SOURCE = originalSource;

      for (const [key, value] of originalTemp) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
});

/**
 * The clipboard path truncates twice: once inside the PowerShell probe and once
 * on the JavaScript side of `readClipboardSnapshot`. Both must stop on a code
 * point boundary, so these cases mock `execFile` with the text a correct probe
 * hands back and assert what actually reaches the editor.
 *
 * The first response seeds the startup baseline and the later ones are the
 * clipboard contents that must be pasted, because a baseline equal to the
 * pasted text would hit the no-re-paste guard.
 */
async function withClipboardBoundaryRead({ maxChars, responses, body }) {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalEnv = new Map(
    [
      "PI_SUPERWHISPER_PASTE",
      "PI_SUPERWHISPER_PASTE_SOURCE",
      "PI_SUPERWHISPER_PASTE_INTERVAL_MS",
      "PI_SUPERWHISPER_PASTE_MAX_CHARS",
    ].map((key) => [key, process.env[key]]),
  );
  const originalTemp = new Map(["TMP", "TEMP", "TMPDIR"].map((key) => [key, process.env[key]]));
  const tempModules = [];
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-superwhisper-paste-surrogate-"));
  const harness = createClipboardHarness();
  const reads = [];
  const readOptions = [];

  const respond = (_file, _args, options) => {
    readOptions.push(options);
    const next = responses[Math.min(reads.length, responses.length - 1)];
    reads.push(next);
    return clipboardResult(next);
  };

  const execFileMock = (_file, args, options, callback) => {
    // The capability probe answers before any clipboard read; it must not
    // consume one response from this test's sequence.
    const stdout = isPowerShellProbeArgs(args) ? "" : respond(_file, args, options);
    queueMicrotask(() => callback(null, stdout, ""));
    return { kill() {} };
  };
  // The extension awaits the promisified `execFile`, so the promisified form
  // delegates to the callback mock and only one path records each read.
  execFileMock[promisify.custom] = (_file, args, options) =>
    new Promise((resolve, reject) => {
      execFileMock(_file, args, options, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    });

  childProcess.execFile = execFileMock;
  syncBuiltinESMExports();
  // Swallow only the extension's terminal escape writes. The node:test runner
  // reports through this stream, and dropping its frames can hang the run.
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === "string" && chunk.startsWith("\u001b")
      ? true
      : originalWrite.call(process.stdout, chunk, ...rest);
  process.env.PI_SUPERWHISPER_PASTE = "on";
  // These cases assert clipboard behaviour specifically, so pin the source
  // rather than letting `auto` prefer the recordings path on this machine.
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "20";
  if (maxChars === undefined) delete process.env.PI_SUPERWHISPER_PASTE_MAX_CHARS;
  else process.env.PI_SUPERWHISPER_PASTE_MAX_CHARS = maxChars;
  process.env.TMP = tempRoot;
  process.env.TEMP = tempRoot;
  process.env.TMPDIR = tempRoot;

  let sessionStarted = false;
  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    imported.module.default(harness.pi);
    await assert.doesNotReject(
      harness.handler("session_start")({}, harness.ctx),
      "a clipboard read must not abort Pi session startup",
    );
    sessionStarted = true;
    await body({
      harness,
      reads,
      readOptions,
      clipboardReadMaxBuffer: imported.module.clipboardReadMaxBuffer,
    });
  } finally {
    try {
      if (sessionStarted) await harness.handler("session_shutdown")();
    } finally {
      childProcess.execFile = originalExecFile;
      syncBuiltinESMExports();
      process.stdout.write = originalWrite;

      for (const [key, value] of originalEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const [key, value] of originalTemp) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }

      await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
}

/** Every assertion a truncated paste must satisfy: whole code points only. */
function assertWholeCodePoints(text, label) {
  assert.ok(!text.includes("\uFFFD"), `${label}: no replacement character`);
  assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text), `${label}: no lone low surrogate`);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text), `${label}: no lone high surrogate`);
  assert.equal(Array.from(text).join(""), text, `${label}: Array.from round-trips`);
}

test("regression: a clipboard cut landing exactly after an astral character keeps it whole", async () => {
  await withClipboardBoundaryRead({
    maxChars: "4",
    // Four code units of dictation that end exactly on the emoji.
    responses: ["startup baseline", "startup baseline", "ab\uD83D\uDE00cd"],
    body: async ({ harness }) => {
      await waitFor(() => harness.pasted.length === 1, "expected the clipboard text to be pasted");
      assert.deepEqual(harness.pasted, ["ab\uD83D\uDE00"]);
      assert.equal(harness.pasted[0].length, 4, "kept text is exactly the limit");
      assert.equal(harness.pasted[0].codePointAt(2), 0x1f600, "the emoji survives whole");
      assertWholeCodePoints(harness.pasted[0], "exact-boundary paste");
    },
  });
});

test("regression: a clipboard cut inside a surrogate pair drops the astral character whole", async () => {
  await withClipboardBoundaryRead({
    maxChars: "4",
    // `abc😀de`: a raw `slice(0, 4)` would keep the high half of the emoji.
    responses: ["startup baseline", "startup baseline", "abc\uD83D\uDE00de"],
    body: async ({ harness }) => {
      await waitFor(() => harness.pasted.length === 1, "expected the clipboard text to be pasted");
      assert.deepEqual(harness.pasted, ["abc"]);
      assert.equal(harness.pasted[0].length, 3, "the pair is dropped, so one unit goes too");
      assertWholeCodePoints(harness.pasted[0], "straddling paste");
    },
  });
});

test("regression: the clipboard default limit stays 8000 code units without PI_SUPERWHISPER_PASTE_MAX_CHARS", async () => {
  // The emoji starts at unit 7999, so it straddles the default 8000 cut.
  const long = `${"a".repeat(7999)}\uD83D\uDE00${"b".repeat(10)}`;
  await withClipboardBoundaryRead({
    maxChars: undefined,
    responses: ["startup baseline", "startup baseline", long],
    body: async ({ harness, readOptions, clipboardReadMaxBuffer }) => {
      await waitFor(() => harness.pasted.length === 1, "expected the clipboard text to be pasted");
      assert.deepEqual(harness.pasted, ["a".repeat(7999)]);
      assert.equal(harness.pasted[0].length, 7999, "the straddling pair is dropped whole");
      assertWholeCodePoints(harness.pasted[0], "default-limit paste");

      const sizes = readOptions.map((options) => options?.maxBuffer);
      assert.ok(sizes.length > 0, "expected at least one clipboard read");
      assert.ok(
        sizes.every((size) => size === clipboardReadMaxBuffer(8000)),
        `maxBuffer must stay sized from the 8000 default: ${JSON.stringify(sizes)}`,
      );
    },
  });
});

test("regression: PI_SUPERWHISPER_PASTE_MAX_CHARS still sizes maxBuffer from the configured limit", async () => {
  await withClipboardBoundaryRead({
    maxChars: "4096",
    responses: ["startup baseline", "startup baseline", "dictated after the configured limit"],
    body: async ({ harness, readOptions, clipboardReadMaxBuffer }) => {
      await waitFor(() => harness.pasted.length === 1, "expected the clipboard text to be pasted");
      assert.deepEqual(harness.pasted, ["dictated after the configured limit"]);

      const sizes = readOptions.map((options) => options?.maxBuffer);
      assert.ok(sizes.length > 0, "expected at least one clipboard read");
      assert.ok(
        sizes.every((size) => size === clipboardReadMaxBuffer(4096)),
        `maxBuffer must be sized from the configured limit: ${JSON.stringify(sizes)}`,
      );
    },
  });
});

/**
 * The probe writes `ConvertTo-Json -Compress` output, so a control character
 * costs six bytes (`\u0000`) rather than the four a UTF-16 unit takes in memory.
 * Sizing the read buffer from the raw text made a control-character-heavy
 * clipboard overflow `maxBuffer`, and every poll then reported
 * `clipboard read failed`. These cases need no `powershell.exe`, so they run on
 * the Ubuntu CI job.
 */
test("regression: the clipboard read buffer covers the escaped worst case", async () => {
  const imported = await importExtensionFromTypeScript();
  try {
    const { clipboardReadMaxBuffer } = imported.module;
    assert.equal(
      typeof clipboardReadMaxBuffer,
      "function",
      "expected an exported clipboardReadMaxBuffer helper",
    );

    /** The JSON payload a probe holding `limit` control characters would emit. */
    const escapedPayload = (limit) =>
      JSON.stringify({
        text: "\u0000".repeat(limit),
        ownerProcessName: "Superwhisper",
        ownerProcessPath: `C:\\Program Files\\Superwhisper\\${"a".repeat(512)}\\Superwhisper.exe`,
      });

    for (const limit of [8000, 16]) {
      const payload = escapedPayload(limit);
      const bytes = Buffer.byteLength(payload, "utf8");
      const buffer = clipboardReadMaxBuffer(limit);
      assert.ok(
        bytes <= buffer,
        `limit ${limit}: a ${bytes}-byte payload must fit the ${buffer}-byte read buffer`,
      );
    }

    // The default case must beat the old `limit * 4 + 1024` bound, which is
    // exactly the sizing that overflowed.
    const defaultPayload = Buffer.byteLength(escapedPayload(8000), "utf8");
    assert.ok(
      defaultPayload > 8000 * 4 + 1024,
      `the regression payload must exceed the old bound: ${defaultPayload} bytes`,
    );

    assert.ok(
      clipboardReadMaxBuffer(16) < clipboardReadMaxBuffer(8000),
      "the buffer must follow the configured limit instead of a fixed ceiling",
    );
  } finally {
    await imported.cleanup();
  }
});

test("regression: a control-character clipboard at the limit fits the buffer the bridge passes", async () => {
  // The real probe emits `limit` control characters as `limit * 6` bytes of
  // `\u0000`, which the old `limit * 4 + 1024` buffer could not hold.
  const text = "\u0000".repeat(8000);
  await withClipboardBoundaryRead({
    maxChars: undefined,
    responses: ["startup baseline", "startup baseline", text],
    body: async ({ harness, readOptions, clipboardReadMaxBuffer }) => {
      await waitFor(
        () => harness.pasted.length === 1,
        "expected the control-character clipboard to be pasted",
      );
      assert.deepEqual(harness.pasted, [text]);

      const payloadBytes = Buffer.byteLength(clipboardResult(text), "utf8");
      const sizes = readOptions.map((options) => options?.maxBuffer);
      assert.ok(sizes.length > 0, "expected at least one clipboard read");
      assert.ok(
        sizes.every((size) => size >= payloadBytes),
        `every read buffer must hold the escaped payload: ${JSON.stringify({ sizes, payloadBytes })}`,
      );
      assert.ok(
        sizes.every((size) => size === clipboardReadMaxBuffer(8000)),
        `maxBuffer must be the escaped bound for the default limit: ${JSON.stringify(sizes)}`,
      );
    },
  });
});
