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
  return loadExtensionModule({ prefix: "pi-superwhisper-paste-test" });
}

function createPiHarness() {
  const handlers = new Map();
  const commands = new Map();
  return {
    pi: {
      registerCommand(commandName, options) {
        commands.set(commandName, options);
      },
      on(eventName, handler) {
        handlers.set(eventName, handler);
      },
    },
    handler(eventName) {
      const handler = handlers.get(eventName);
      assert.equal(typeof handler, "function", `missing handler for ${eventName}`);
      return handler;
    },
    command(commandName) {
      const command = commands.get(commandName);
      assert.equal(typeof command?.handler, "function", `missing command for ${commandName}`);
      return command;
    },
  };
}

function createRuntimeContext() {
  let stale = false;
  let terminalInputHandler;
  let unsubscribeCalled = false;
  const statusUpdates = [];
  const pastedTexts = [];
  let editorReadCount = 0;

  const assertFresh = () => {
    if (stale) throw new Error("Pi rejected a stale extension ctx");
  };

  const ui = {
    setStatus(key, value) {
      assertFresh();
      statusUpdates.push([key, value]);
    },
    notify() {
      assertFresh();
    },
    onTerminalInput(handler) {
      assertFresh();
      terminalInputHandler = handler;
      return () => {
        unsubscribeCalled = true;
      };
    },
    pasteToEditor(text) {
      assertFresh();
      pastedTexts.push(text);
    },
    getEditorText() {
      assertFresh();
      editorReadCount++;
      return "";
    },
  };

  return {
    ctx: {
      hasUI: true,
      get ui() {
        assertFresh();
        return ui;
      },
    },
    invalidate() {
      stale = true;
    },
    terminalInput(data) {
      assert.equal(typeof terminalInputHandler, "function", "terminal input handler was not registered");
      return terminalInputHandler(data);
    },
    get unsubscribeCalled() {
      return unsubscribeCalled;
    },
    statusUpdates,
    pastedTexts,
    get editorReadCount() {
      return editorReadCount;
    },
  };
}

test("regression: stale session callbacks do not bubble Pi's stale-ctx guard", async () => {
  // Original failure mode: an old terminal-input callback retained a closed Pi
  // extension ctx. When focus/input arrived later, touching ctx.ui escaped the
  // extension as an uncaughtException from Pi's stale-ctx guard.
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalMode = process.env.PI_SUPERWHISPER_PASTE;
  const originalInterval = process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS;
  const originalSource = process.env.PI_SUPERWHISPER_PASTE_SOURCE;
  const tempModules = [];

  const execFileMock = (_file, _args, _options, callback) => {
    queueMicrotask(() =>
      callback(
        null,
        JSON.stringify({
          text: "clipboard baseline",
          ownerProcessName: "Superwhisper",
          ownerProcessPath: "C:\\Program Files\\Superwhisper\\Superwhisper.exe",
        }),
        "",
      ),
    );
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async () => ({
    stdout: JSON.stringify({
      text: "clipboard baseline",
      ownerProcessName: "Superwhisper",
      ownerProcessPath: "C:\\Program Files\\Superwhisper\\Superwhisper.exe",
    }),
    stderr: "",
  });

  childProcess.execFile = execFileMock;
  syncBuiltinESMExports();

  // Swallow only the extension's terminal escape writes. The node:test runner
  // reports through this stream, and dropping its frames can hang the run.
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === "string" && chunk.startsWith("[") ? true : originalWrite.call(process.stdout, chunk, ...rest);
  process.env.PI_SUPERWHISPER_PASTE = "on";
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "60000";

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    const superwhisperPaste = imported.module.default;

    const harness = createPiHarness();
    superwhisperPaste(harness.pi);
    harness.command("sw-paste:on");
    harness.command("sw-paste:off");

    const runtime = createRuntimeContext();
    await harness.handler("session_start")({}, runtime.ctx);

    runtime.invalidate();
    await harness.handler("session_shutdown")();
    assert.equal(runtime.unsubscribeCalled, true);

    assert.doesNotThrow(() => runtime.terminalInput("\x1b[O"));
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

test("regression: current session UI access reads the editor before pasting", async () => {
  const originalExecFile = childProcess.execFile;
  const originalWrite = process.stdout.write;
  const originalMode = process.env.PI_SUPERWHISPER_PASTE;
  const originalInterval = process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS;
  const originalSource = process.env.PI_SUPERWHISPER_PASTE_SOURCE;
  const tempModules = [];
  const clipboardSnapshots = ["clipboard baseline", "clipboard baseline", "dictated text"];
  let clipboardReadCount = 0;

  const snapshotJson = () => {
    const text = clipboardSnapshots[Math.min(clipboardReadCount++, clipboardSnapshots.length - 1)];
    return JSON.stringify({
      text,
      ownerProcessName: "Superwhisper",
      ownerProcessPath: "C:\\Program Files\\Superwhisper\\Superwhisper.exe",
    });
  };
  const execFileMock = (_file, args, _options, callback) => {
    // The capability probe is not a clipboard read, so it must not consume a
    // slot of this test's snapshot sequence.
    const stdout = isPowerShellProbeArgs(args) ? "" : snapshotJson();
    queueMicrotask(() => callback(null, stdout, ""));
    return { kill() {} };
  };
  execFileMock[promisify.custom] = async (_file, args) => ({
    stdout: isPowerShellProbeArgs(args) ? "" : snapshotJson(),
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
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "10";

  try {
    const imported = await importExtensionFromTypeScript();
    tempModules.push(imported);
    const harness = createPiHarness();
    imported.module.default(harness.pi);

    const runtime = createRuntimeContext();
    await harness.handler("session_start")({}, runtime.ctx);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await harness.handler("session_shutdown")();

    assert.ok(runtime.statusUpdates.some(([key]) => key === "superwhisper-paste"));
    assert.ok(runtime.editorReadCount > 0, "expected to inspect the current editor contents");
    assert.deepEqual(runtime.pastedTexts, ["dictated text"]);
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
