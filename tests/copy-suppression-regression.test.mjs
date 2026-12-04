import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { loadExtensionModule } from "./helpers/load-extension.mjs";
import { isPowerShellProbeArgs } from "./helpers/powershell-probe.mjs";

const extensionUrl = new URL("../extensions/index.ts", import.meta.url);

async function importExtensionFromTypeScript() {
  return loadExtensionModule({ prefix: "pi-superwhisper-paste-copy" });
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

function createRuntimeContext(pasted) {
  let terminalInputHandler;

  return {
    ctx: {
      hasUI: true,
      ui: {
        setStatus() {},
        notify() {},
        onTerminalInput(handler) {
          terminalInputHandler = handler;
          return () => {};
        },
        pasteToEditor(text) {
          pasted.push(text);
        },
        getEditorText() {
          return pasted.join("");
        },
      },
    },
    terminalInput(data) {
      assert.equal(typeof terminalInputHandler, "function", "terminal input handler was not registered");
      return terminalInputHandler(data);
    },
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("regression: local terminal copy does not auto-paste into Pi", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalMode = process.env.PI_SUPERWHISPER_PASTE;
  const originalInterval = process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS;
  const originalSource = process.env.PI_SUPERWHISPER_PASTE_SOURCE;
  const originalIgnoreCopy = process.env.PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS;
  const tempModules = [];

  let clipboardSnapshot = {
    text: "baseline",
    ownerProcessName: "Superwhisper",
    ownerProcessPath: "C:\\Program Files\\Superwhisper\\Superwhisper.exe",
  };
  const pasted = [];

  // The capability probe runs before the first clipboard read, so answer it
  // separately instead of with clipboard JSON.
  const execFileMock = (_file, args, _options, callback) => {
    const stdout = isPowerShellProbeArgs(args) ? "" : JSON.stringify(clipboardSnapshot);
    queueMicrotask(() => callback(null, stdout, ""));
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async (_file, args) => ({
    stdout: isPowerShellProbeArgs(args) ? "" : JSON.stringify(clipboardSnapshot),
    stderr: "",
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
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "25";
  process.env.PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS = "80";

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    const superwhisperPaste = imported.module.default;

    const harness = createPiHarness();
    superwhisperPaste(harness.pi);

    const runtime = createRuntimeContext(pasted);
    await harness.handler("session_start")({}, runtime.ctx);

    clipboardSnapshot = {
      text: "copied from active cli",
      ownerProcessName: "WindowsTerminal",
      ownerProcessPath:
        "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\WindowsTerminal.exe",
    };
    await wait(140);
    assert.deepEqual(pasted, []);

    clipboardSnapshot = {
      text: "copied from active cli 2",
      ownerProcessName: "WindowsTerminal",
      ownerProcessPath:
        "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\WindowsTerminal.exe",
    };
    runtime.terminalInput("\x03");
    await wait(140);
    assert.deepEqual(pasted, []);

    clipboardSnapshot = {
      text: "dictated by superwhisper",
      ownerProcessName: "Superwhisper",
      ownerProcessPath: "C:\\Program Files\\Superwhisper\\Superwhisper.exe",
    };
    await wait(140);
    assert.deepEqual(pasted, ["dictated by superwhisper"]);

    await harness.handler("session_shutdown")();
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

    if (originalIgnoreCopy === undefined) delete process.env.PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS;
    else process.env.PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS = originalIgnoreCopy;

    await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
  }
});

test("regression: Code host owner is blocked by terminal denylist", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalMode = process.env.PI_SUPERWHISPER_PASTE;
  const originalInterval = process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS;
  const originalSource = process.env.PI_SUPERWHISPER_PASTE_SOURCE;
  const tempModules = [];

  let clipboardSnapshot = {
    text: "baseline",
    ownerProcessName: "Code",
    ownerProcessPath: "C:\\Users\\Keisu\\AppData\\Local\\Programs\\Cursor\\Cursor.exe",
  };
  const pasted = [];

  // The capability probe runs before the first clipboard read, so answer it
  // separately instead of with clipboard JSON.
  const execFileMock = (_file, args, _options, callback) => {
    const stdout = isPowerShellProbeArgs(args) ? "" : JSON.stringify(clipboardSnapshot);
    queueMicrotask(() => callback(null, stdout, ""));
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async (_file, args) => ({
    stdout: isPowerShellProbeArgs(args) ? "" : JSON.stringify(clipboardSnapshot),
    stderr: "",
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
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "25";

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    const superwhisperPaste = imported.module.default;

    const harness = createPiHarness();
    superwhisperPaste(harness.pi);

    const runtime = createRuntimeContext(pasted);
    await harness.handler("session_start")({}, runtime.ctx);

    clipboardSnapshot = {
      text: "dictated by superwhisper in code host",
      ownerProcessName: "Code",
      ownerProcessPath: "C:\\Users\\Keisu\\AppData\\Local\\Programs\\Cursor\\Cursor.exe",
    };

    await wait(140);
    assert.deepEqual(pasted, []);

    await harness.handler("session_shutdown")();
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

    await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
  }
});

test("regression: local copy shortcuts suppress the next auto-paste", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalMode = process.env.PI_SUPERWHISPER_PASTE;
  const originalInterval = process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS;
  const originalSource = process.env.PI_SUPERWHISPER_PASTE_SOURCE;
  const originalIgnoreCopy = process.env.PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS;
  const tempModules = [];

  const superwhisperOwner = {
    ownerProcessName: "Superwhisper",
    ownerProcessPath: "C:\Program Files\Superwhisper\Superwhisper.exe",
  };

  let clipboardSnapshot = { text: "baseline", ...superwhisperOwner };

  // The capability probe runs before the first clipboard read, so answer it
  // separately instead of with clipboard JSON.
  const execFileMock = (_file, args, _options, callback) => {
    const stdout = isPowerShellProbeArgs(args) ? "" : JSON.stringify(clipboardSnapshot);
    queueMicrotask(() => callback(null, stdout, ""));
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async (_file, args) => ({
    stdout: isPowerShellProbeArgs(args) ? "" : JSON.stringify(clipboardSnapshot),
    stderr: "",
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
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "25";
  // Keep the suppression window well above the polling interval so the observed
  // result reflects the shortcut lookup rather than timer jitter.
  process.env.PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS = "1000";

  let session = 0;
  async function runSession(input) {
    session += 1;
    clipboardSnapshot = { text: `baseline ${session}`, ...superwhisperOwner };

    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    const superwhisperPaste = imported.module.default;

    const harness = createPiHarness();
    superwhisperPaste(harness.pi);

    const pasted = [];
    const runtime = createRuntimeContext(pasted);
    await harness.handler("session_start")({}, runtime.ctx);

    if (input !== undefined) runtime.terminalInput(input);

    const dictated = `dictated by superwhisper ${session}`;
    clipboardSnapshot = { text: dictated, ...superwhisperOwner };
    await wait(160);

    await harness.handler("session_shutdown")();
    return { pasted, dictated };
  }

  try {
    for (const [label, input] of [
      ["Ctrl+C", "\x03"],
      ["Ctrl+Insert", "\x1b[2;5~"],
      ["Ctrl+Shift+Insert", "\x1b[2;6~"],
      ["Ctrl+Shift+C CSI-u", "\x1b[99;6u"],
      ["Ctrl+Shift+Upper C CSI-u", "\x1b[67;6u"],
    ]) {
      const { pasted } = await runSession(input);
      assert.deepEqual(
        pasted,
        [],
        `local copy shortcut ${label} (${JSON.stringify(input)}) must suppress the next auto-paste`,
      );
    }

    const { pasted, dictated } = await runSession("a");
    assert.deepEqual(
      pasted,
      [dictated],
      "plain terminal input must not suppress the next auto-paste",
    );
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

    if (originalIgnoreCopy === undefined) delete process.env.PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS;
    else process.env.PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS = originalIgnoreCopy;

    await Promise.all(tempModules.map(({ cleanup }) => cleanup()));
  }
});
