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
  const execFileMock = (_file, _args, _options, callback) => {
    queueMicrotask(() => callback(null, stdoutForRead(), ""));
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async () => ({ stdout: stdoutForRead(), stderr: "" });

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
