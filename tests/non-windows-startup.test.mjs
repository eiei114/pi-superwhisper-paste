/**
 * Pins the startup guard for hosts that cannot run PowerShell at all.
 *
 * The clipboard path shells out to `powershell.exe`, so on macOS, Linux, or a
 * Windows image with no `powershell.exe` on `PATH` every poll tick fails forever
 * behind a permanent `clipboard read failed` line. These tests inject the
 * capability probe, so none of them depends on the host platform or on a real
 * PowerShell being installed.
 *
 * The probe is private, so this suite uses the `transform` seam in
 * `tests/helpers/load-extension.mjs` exactly like `env-config-and-input-control`.
 * No test reads the real clipboard: `execFile` is always stubbed.
 */

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { loadExtensionModule } from "./helpers/load-extension.mjs";

const extensionUrl = new URL("../extensions/index.ts", import.meta.url);

const ENV_KEYS = [
  "PI_SUPERWHISPER_PASTE",
  "PI_SUPERWHISPER_PASTE_SOURCE",
  "PI_SUPERWHISPER_PASTE_RECORDINGS_DIR",
  "PI_SUPERWHISPER_PASTE_INTERVAL_MS",
  "PI_SUPERWHISPER_PASTE_DEBUG",
];

function snapshotEnv() {
  const original = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  return () => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** Exposes the private capability seam in the temp copy only. */
function instrumentExtensionSource(source, name) {
  if (name !== "index.ts") return source;
  return `${source}

export {
  state,
  statusText,
  clipboardCapability,
  probeWindowsPowerShell,
  NOT_SUPPORTED_NOTIFY,
};
export function __setClipboardProbe(probe) {
  clipboardProbe = probe;
  state.capability = undefined;
}
`;
}

async function loadInstrumented(prefix) {
  return loadExtensionModule({ prefix, transform: instrumentExtensionSource });
}

function createPiHarness() {
  const handlers = new Map();
  const commands = new Map();
  return {
    pi: {
      registerCommand(name, definition) {
        commands.set(name, definition);
      },
      on(eventName, handler) {
        handlers.set(eventName, handler);
      },
    },
    commands,
    handler(eventName) {
      const handler = handlers.get(eventName);
      assert.equal(typeof handler, "function", `missing handler for ${eventName}`);
      return handler;
    },
  };
}

/** Records status/notification/paste calls made through the Pi UI seam. */
function createCtx() {
  const statuses = [];
  const notifications = [];
  const pasted = [];
  return {
    ctx: {
      hasUI: true,
      ui: {
        setStatus(key, value) {
          statuses.push([key, value]);
        },
        notify(message, level) {
          notifications.push([message, level]);
        },
        onTerminalInput() {
          return () => {};
        },
        pasteToEditor(text) {
          pasted.push(text);
        },
        getEditorText() {
          return "";
        },
      },
    },
    statuses,
    notifications,
    pasted,
    statusValues() {
      return statuses.map(([, value]) => value).filter((value) => typeof value === "string");
    },
  };
}

/**
 * Replaces `execFile` with a stub that never answers a clipboard read, and
 * counts every spawn so a test can prove no probe/read happened at all.
 */
function stubExecFile({ rejectWith } = {}) {
  const calls = [];
  const mock = (file, args, _options, callback) => {
    calls.push({ file, args });
    if (rejectWith) queueMicrotask(() => callback(rejectWith));
    else queueMicrotask(() => callback(null, JSON.stringify({ text: "" }), ""));
    return { kill() {} };
  };
  mock[promisify.custom] = async (file, args) => {
    calls.push({ file, args });
    if (rejectWith) throw rejectWith;
    return { stdout: JSON.stringify({ text: "" }), stderr: "" };
  };
  return { mock, calls };
}

const UNSUPPORTED = { supported: false, reason: "ENOENT: spawn powershell.exe" };

test("a failed probe returns an unsupported verdict instead of throwing", async (t) => {
  const restoreEnv = snapshotEnv();
  t.after(restoreEnv);
  const originalExecFile = childProcess.execFile;
  const modules = [];
  t.after(async () => {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    await Promise.all(modules.map(({ cleanup }) => cleanup()));
  });

  const failure = Object.assign(new Error("spawn powershell.exe ENOENT"), {
    code: "ENOENT",
  });
  const { mock, calls } = stubExecFile({ rejectWith: failure });
  childProcess.execFile = mock;
  syncBuiltinESMExports();

  const loaded = await loadInstrumented("sw-paste-capability");
  modules.push(loaded);

  // The default probe is the real one, so this asserts the shipped helper.
  const verdict = await loaded.module.probeWindowsPowerShell();
  assert.equal(verdict.supported, false);
  assert.match(verdict.reason, /ENOENT/);
  assert.match(verdict.reason, /powershell[.]exe/);

  // The probe really ran `powershell.exe` with a no-op command.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "powershell.exe");
  assert.deepEqual(calls[0].args, ["-NoProfile", "-Command", "exit 0"]);
});

test("session_start on an unsupported host starts no polling and says why once", async (t) => {
  const restoreEnv = snapshotEnv();
  t.after(restoreEnv);
  const originalExecFile = childProcess.execFile;
  const originalEmitWarning = process.emitWarning;
  const originalWrite = process.stdout.write;
  const modules = [];
  t.after(async () => {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    process.emitWarning = originalEmitWarning;
    process.stdout.write = originalWrite;
    await Promise.all(modules.map(({ cleanup }) => cleanup()));
  });

  const { mock, calls } = stubExecFile();
  childProcess.execFile = mock;
  syncBuiltinESMExports();
  process.env.PI_SUPERWHISPER_PASTE = "on";
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  // A long interval: if a poll interval were created it could never tick, so
  // `state.interval` is the observable the acceptance criterion names.
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "60000";

  const loaded = await loadInstrumented("sw-paste-unsupported");
  modules.push(loaded);
  loaded.module.__setClipboardProbe(async () => UNSUPPORTED);

  const harness = createPiHarness();
  loaded.module.default(harness.pi);
  const runtime = createCtx();

  await harness.handler("session_start")({}, runtime.ctx);

  assert.equal(loaded.module.state.mode, "on");
  assert.equal(loaded.module.state.interval, undefined, "no clipboard poll interval is started");
  assert.equal(loaded.module.state.unsubscribeTerminalInput, undefined, "no focus tracking is set up");
  assert.equal(calls.length, 0, "an unsupported host never spawns powershell.exe");

  // The status names the requirement and does not claim focus/active state.
  const status = loaded.module.statusText();
  assert.ok(status, "an unsupported host still shows a bridge status");
  assert.match(status, /needs Windows PowerShell/i);
  assert.doesNotMatch(status, /clipboard active/);
  assert.doesNotMatch(status, /standby/);
  assert.doesNotMatch(status, /clipboard read failed/);

  // Exactly one notification, and it carries the reason and level.
  assert.equal(runtime.notifications.length, 1, "startup notifies exactly once");
  assert.equal(runtime.notifications[0][0], loaded.module.NOT_SUPPORTED_NOTIFY);
  assert.equal(runtime.notifications[0][1], "warning");
  assert.match(runtime.notifications[0][0], /Windows PowerShell/);

  await harness.handler("session_shutdown")();
});

test("/sw-paste:on on an unsupported host repeats the reason once per invocation", async (t) => {
  const restoreEnv = snapshotEnv();
  t.after(restoreEnv);
  const originalExecFile = childProcess.execFile;
  const modules = [];
  t.after(async () => {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    await Promise.all(modules.map(({ cleanup }) => cleanup()));
  });

  const { mock, calls } = stubExecFile();
  childProcess.execFile = mock;
  syncBuiltinESMExports();
  process.env.PI_SUPERWHISPER_PASTE = "off";
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "60000";

  const loaded = await loadInstrumented("sw-paste-unsupported-on");
  modules.push(loaded);
  loaded.module.__setClipboardProbe(async () => UNSUPPORTED);

  const harness = createPiHarness();
  loaded.module.default(harness.pi);
  const runtime = createCtx();

  await harness.handler("session_start")({}, runtime.ctx);
  assert.equal(loaded.module.state.mode, "off");
  assert.equal(runtime.notifications.length, 0, "a disabled bridge is silent at startup");

  // Two explicit enables: one repeat each, never silence and never polling.
  for (const expected of [1, 2]) {
    assert.deepEqual(
      await harness.handler("input")({ text: "/sw-paste:on" }, runtime.ctx),
      { action: "handled" },
    );
    assert.equal(runtime.notifications.length, expected);
    assert.equal(runtime.notifications.at(-1)[0], loaded.module.NOT_SUPPORTED_NOTIFY);
    assert.equal(loaded.module.state.mode, "on");
    assert.equal(loaded.module.state.interval, undefined, "still no polling");
  }
  assert.equal(calls.length, 0, "an unsupported host never spawns powershell.exe");

  // The command handler is the same path.
  await harness.commands.get("sw-paste:on").handler(undefined, runtime.ctx);
  assert.equal(runtime.notifications.length, 3);

  await harness.handler("session_shutdown")();
});

test("PI_SUPERWHISPER_PASTE_DEBUG=1 explains the failed probe through emitWarning only", async (t) => {
  const restoreEnv = snapshotEnv();
  t.after(restoreEnv);
  const originalExecFile = childProcess.execFile;
  const originalEmitWarning = process.emitWarning;
  const originalWrite = process.stdout.write;
  const modules = [];
  t.after(async () => {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    process.emitWarning = originalEmitWarning;
    process.stdout.write = originalWrite;
    await Promise.all(modules.map(({ cleanup }) => cleanup()));
  });

  const written = [];
  process.stdout.write = (chunk, ...rest) => {
    written.push(String(chunk));
    return true;
  };
  const warnings = [];
  process.emitWarning = (message) => {
    warnings.push(String(message));
    return undefined;
  };

  const failure = Object.assign(new Error("spawn powershell.exe ENOENT"), {
    code: "ENOENT",
  });
  const { mock } = stubExecFile({ rejectWith: failure });
  childProcess.execFile = mock;
  syncBuiltinESMExports();
  process.env.PI_SUPERWHISPER_PASTE = "on";

  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  process.env.PI_SUPERWHISPER_PASTE_DEBUG = "1";

  const loaded = await loadInstrumented("sw-paste-unsupported-debug");
  modules.push(loaded);

  const harness = createPiHarness();
  loaded.module.default(harness.pi);
  const runtime = createCtx();

  // Exercise the shipped probe, not an injected one: the diagnostic must come
  // from the real failure path.
  const verdict = await loaded.module.probeWindowsPowerShell();
  assert.equal(verdict.supported, false);

  assert.ok(warnings.length > 0, "a debug run emits a warning for the failed probe");
  assert.ok(
    warnings.some((line) => /[[]superwhisper-paste]/i.test(line) && /probe failed/i.test(line)),
    `expected a probe-failure warning, got ${JSON.stringify(warnings)}`,
  );
  assert.ok(
    warnings.some((line) => /ENOENT|powershell/i.test(line)),
    `expected the warning to name the cause, got ${JSON.stringify(warnings)}`,
  );
  assert.ok(
    !written.some((chunk) => chunk.includes("[superwhisper-paste]")),
    "diagnostics must never reach stdout",
  );

  // A debug run with the verdict already cached still starts nothing.
  loaded.module.__setClipboardProbe(async () => UNSUPPORTED);
  await harness.handler("session_start")({}, runtime.ctx);
  assert.equal(loaded.module.state.interval, undefined);
  assert.equal(loaded.module.state.unsubscribeTerminalInput, undefined);

  await harness.handler("session_shutdown")();
});

test("a host without PowerShell still starts the recording source", async (t) => {
  const restoreEnv = snapshotEnv();
  t.after(restoreEnv);
  const originalExecFile = childProcess.execFile;
  const modules = [];
  const dir = await mkdtemp(join(tmpdir(), "sw-paste-unsupported-rec-"));
  t.after(async () => {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
    await Promise.all(modules.map(({ cleanup }) => cleanup()));
  });

  const { mock, calls } = stubExecFile();
  childProcess.execFile = mock;
  syncBuiltinESMExports();
  process.env.PI_SUPERWHISPER_PASTE = "on";
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "recording";
  process.env.PI_SUPERWHISPER_PASTE_RECORDINGS_DIR = dir;

  const loaded = await loadInstrumented("sw-paste-unsupported-recording");
  modules.push(loaded);

  let probeCalls = 0;
  loaded.module.__setClipboardProbe(async () => {
    probeCalls += 1;
    return UNSUPPORTED;
  });

  const harness = createPiHarness();
  loaded.module.default(harness.pi);
  const runtime = createCtx();

  await harness.handler("session_start")({}, runtime.ctx);

  assert.equal(loaded.module.state.interval, undefined, "no clipboard polling on this source");
  assert.ok(loaded.module.state.recordingSource, "the recordings watcher is running");
  assert.equal(loaded.module.state.recordingSource.isRunning(), true);
  assert.equal(probeCalls, 0, "the clipboard guard must not gate the recording source");

  const status = loaded.module.statusText();
  assert.ok(status);
  assert.doesNotMatch(status, /needs Windows PowerShell/i);
  assert.equal(runtime.notifications.length, 0, "the recording source needs no warning");

  await harness.handler("session_shutdown")();
});

test("a supported verdict keeps clipboard polling, baseline and diagnostics intact", async (t) => {
  const restoreEnv = snapshotEnv();
  t.after(restoreEnv);
  const originalExecFile = childProcess.execFile;
  const modules = [];
  t.after(async () => {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    await Promise.all(modules.map(({ cleanup }) => cleanup()));
  });

  const { mock, calls } = stubExecFile();
  mock[promisify.custom] = async () => ({
    stdout: JSON.stringify({ text: "baseline" }),
    stderr: "",
  });
  childProcess.execFile = mock;
  syncBuiltinESMExports();
  process.env.PI_SUPERWHISPER_PASTE = "on";
  process.env.PI_SUPERWHISPER_PASTE_SOURCE = "clipboard";
  process.env.PI_SUPERWHISPER_PASTE_INTERVAL_MS = "60000";

  const loaded = await loadInstrumented("sw-paste-supported");
  modules.push(loaded);

  let probeCalls = 0;
  loaded.module.__setClipboardProbe(async () => {
    probeCalls += 1;
    return { supported: true };
  });

  const harness = createPiHarness();
  loaded.module.default(harness.pi);
  const runtime = createCtx();

  await harness.handler("session_start")({}, runtime.ctx);

  assert.ok(loaded.module.state.interval, "a supported host still polls the clipboard");
  assert.equal(loaded.module.state.lastClipboard, "baseline", "the baseline read still happens");
  assert.equal(calls.filter(({ args }) => args?.[2] === "exit 0").length, 0,
    "an injected verdict is used instead of the real probe");
  assert.equal(probeCalls, 1, "the verdict is probed once per session");

  const status = loaded.module.statusText();
  assert.match(status, /clipboard active/);
  assert.equal(runtime.notifications.length, 0, "a supported host gets no warning");

  // The verdict is cached for the poll hot path.
  await loaded.module.clipboardCapability();
  assert.equal(probeCalls, 1, "cached verdict is reused");

  await harness.handler("session_shutdown")();
});
