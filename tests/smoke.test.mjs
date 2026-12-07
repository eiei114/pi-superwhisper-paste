import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const extensionSource = await readFile(new URL("../extensions/index.ts", import.meta.url), "utf8");
const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const examplesDoc = await readFile(new URL("../docs/examples.md", import.meta.url), "utf8");

test("package declares pi resources", () => {
  assert.deepEqual(packageJson.pi.extensions, ["./extensions"]);
  assert.equal(packageJson.pi.skills, undefined);
  assert.equal(packageJson.pi.prompts, undefined);
  assert.equal(packageJson.pi.themes, undefined);
});

test("package is discoverable as a Pi package", () => {
  assert.ok(packageJson.keywords.includes("pi-package"));
});

test("package uses public publish config", () => {
  assert.equal(packageJson.publishConfig.access, "public");
});

test("package metadata points at the OSS repository", () => {
  assert.equal(packageJson.name, "pi-superwhisper-paste");
  assert.equal(
    packageJson.repository.url,
    "git+https://github.com/eiei114/pi-superwhisper-paste.git",
  );
});

test("extension status version matches package.json", () => {
  const match = extensionSource.match(/const EXTENSION_VERSION = "([^"]+)"/);
  assert.ok(match, "EXTENSION_VERSION constant is declared in extensions/index.ts");
  assert.equal(
    match[1],
    packageJson.version,
    "EXTENSION_VERSION must stay aligned with package.json for live debugging status text",
  );
});

test("README pinned install example matches package.json", () => {
  const pins = [...readme.matchAll(/pi-superwhisper-paste@(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
  assert.ok(pins.length > 0, "README should include a pinned npm install example");
  for (const pin of pins) {
    assert.equal(
      pin,
      packageJson.version,
      "README pinned install examples must match package.json for reproducible installs",
    );
  }
});

test("README status line matches the shipped clipboard-requirement text", () => {
  const summaryMatch = extensionSource.match(/const NEEDS_POWERSHELL_SUMMARY = "([^"]+)";/);
  assert.ok(summaryMatch, "NEEDS_POWERSHELL_SUMMARY must be declared in extensions/index.ts");
  const summary = summaryMatch[1];

  // `statusText()` emits `SW paste v${EXTENSION_VERSION}: ${NEEDS_POWERSHELL_SUMMARY}`.
  const documented = `SW paste v<version>: ${summary}`;
  assert.ok(
    readme.includes(documented),
    `README must document the version-prefixed status line it ships as \`${documented}\``,
  );
  assert.ok(
    readme.includes(`SW paste v${packageJson.version}: ${summary}`),
    "README must show the current release as an example of that status line",
  );
  assert.doesNotMatch(
    readme,
    /`SW paste: clipboard needs Windows PowerShell`/,
    "README must not quote the status line without its version prefix",
  );
});

test("README scopes the PowerShell requirement to the clipboard source", () => {
  assert.doesNotMatch(
    readme,
    /Default-on[^\n]*on Windows/i,
    "the bridge is default-on on every host, so the default-on claim must not be Windows-gated",
  );
  assert.match(
    readme,
    /The `clipboard` source reads the clipboard through `powershell\.exe`/,
    "the requirement paragraph must name the clipboard source as the gated one",
  );
  assert.match(
    readme,
    /`recording` source[^.]*needs no `powershell\.exe`/,
    "the requirement paragraph must say the recording source is not gated",
  );
  assert.match(
    readme,
    /clipboard source starts no polling/,
    "the probe must be described as skipping clipboard polling, not the whole bridge",
  );
  // docs/examples.md already words the same gate; keep the two consistent.
  assert.match(examplesDoc, /This source needs `powershell\.exe`/);
  assert.match(examplesDoc, /needs neither the clipboard nor\s+`powershell\.exe`/);
});

test("CHANGELOG documents the current package version in a release section", () => {
  const escapedVersion = packageJson.version.replace(/\./g, "\\.");
  assert.match(
    changelog,
    new RegExp(`## \\[${escapedVersion}\\]`),
    `CHANGELOG must include a [${packageJson.version}] release section matching package.json`,
  );
  const unreleasedSectionMatch = changelog.match(
    /(?:^|\n)## Unreleased\b([\s\S]*?)(?=\n## \[|$)/,
  );
  assert.ok(unreleasedSectionMatch, "CHANGELOG must include an Unreleased section");

  assert.doesNotMatch(
    unreleasedSectionMatch[1],
    /Bump package version\b/,
    "Released version bumps must not remain under Unreleased",
  );
  assert.doesNotMatch(
    unreleasedSectionMatch[1],
    /Align README pinned npm install example\b/,
    "Released README alignment must not remain under Unreleased",
  );
});

test("CHANGELOG release sections use real dates instead of template placeholders", () => {
  assert.doesNotMatch(
    changelog,
    /## \[[\d.]+\] - YYYY-MM-DD/,
    "CHANGELOG release headers must not keep template placeholder dates",
  );
});

test("docs/examples.md env defaults match extension constants", () => {
  const defaultDenylistMatch = extensionSource.match(
    /const DEFAULT_OWNER_DENYLIST = \[([\s\S]*?)\];/,
  );
  assert.ok(defaultDenylistMatch, "DEFAULT_OWNER_DENYLIST must be declared in extensions/index.ts");

  const defaultDenylistEntries = [...defaultDenylistMatch[1].matchAll(/"([^"]+)"/g)].map(
    (match) => match[1],
  );
  assert.ok(defaultDenylistEntries.length > 0, "DEFAULT_OWNER_DENYLIST must include entries");

  const ownerDenylistRow = examplesDoc.match(
    /\| `PI_SUPERWHISPER_PASTE_OWNER_DENYLIST` \| `([^`]+)` \|/,
  );
  assert.ok(
    ownerDenylistRow,
    "docs/examples.md must document PI_SUPERWHISPER_PASTE_OWNER_DENYLIST default",
  );

  const documentedValue = ownerDenylistRow[1];
  const documentedDenylistEntries = new Set(
    documentedValue
      .replace(/\s*\(and \.exe variants\)\s*$/i, "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  if (/\(and \.exe variants\)/i.test(documentedValue)) {
    for (const entry of defaultDenylistEntries) {
      if (!entry.endsWith(".exe")) continue;
      const baseName = entry.slice(0, -4).toLowerCase();
      if (documentedDenylistEntries.has(baseName)) {
        documentedDenylistEntries.add(entry.toLowerCase());
      }
    }
  }

  assert.deepEqual(
    [...documentedDenylistEntries].sort(),
    [...new Set(defaultDenylistEntries.map((entry) => entry.toLowerCase()))].sort(),
    "docs/examples.md default denylist must exactly match DEFAULT_OWNER_DENYLIST",
  );

  assert.match(examplesDoc, /\| `PI_SUPERWHISPER_PASTE` \| `on` \|/);
  assert.match(examplesDoc, /\| `PI_SUPERWHISPER_PASTE_INTERVAL_MS` \| `800` \|/);
  assert.match(examplesDoc, /\| `PI_SUPERWHISPER_PASTE_MAX_CHARS` \| `8000` \|/);
  assert.match(examplesDoc, /\| `PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS` \| `1500` \|/);
});

test("extension gates clipboard paste to the active terminal tab", () => {
  assert.match(extensionSource, /ENABLE_FOCUS_REPORTING/);
  assert.match(extensionSource, /onTerminalInput/);
  assert.match(extensionSource, /isActiveTab/);
  assert.match(extensionSource, /claimActiveTab/);
});

test("extension suppresses local terminal copy clipboard changes", () => {
  assert.match(extensionSource, /PI_SUPERWHISPER_PASTE_IGNORE_COPY_MS/);
  assert.match(extensionSource, /isLocalCopyShortcut/);
  assert.match(extensionSource, /suppressPasteAfterLocalCopy/);
  assert.match(extensionSource, /shouldSuppressPasteForRecentCopy/);
});

test("extension filters clipboard sources to avoid terminal owners", () => {
  assert.match(extensionSource, /PI_SUPERWHISPER_PASTE_OWNER_DENYLIST/);
  assert.match(extensionSource, /GetClipboardOwner/);
  assert.match(extensionSource, /ownerProcessName/);
  assert.match(extensionSource, /shouldAcceptClipboardSource/);
  assert.match(extensionSource, /windowsterminal/);
});

test("extension keeps pasting while the agent is busy", () => {
  assert.doesNotMatch(extensionSource, /isIdle/);
});

test("extension registers control commands for slash autocomplete", () => {
  assert.match(extensionSource, /registerCommand\("sw-paste:on"/);
  assert.match(extensionSource, /registerCommand\("sw-paste:off"/);
});

test("extension truncates clipboard reads before PowerShell stdout", () => {
  // The probe interpolates a floored limit, so a fractional env value cannot
  // reach PowerShell and be rounded onto the wrong code unit.
  assert.match(extensionSource, /const charLimit = Math\.floor\(limit\);/);
  assert.match(extensionSource, /\$limit = \$\{charLimit\}/);
  assert.match(extensionSource, /Substring\(0, \$end\)/);
  assert.match(extensionSource, /\$last -ge 0xD800 -and \$last -le 0xDBFF/);
  assert.match(extensionSource, /async function readClipboardSnapshot[\s\S]*catch \{/);
});

test("extension truncates clipboard reads through the shared surrogate helper", () => {
  assert.match(
    extensionSource,
    /import \{[\s\S]*truncationEnd,[\s\S]*\} from "\.\/recording-source\.ts";/,
  );
  assert.match(extensionSource, /function truncateClipboardText\(text: string, limit: number\): string/);
  // One rule for both sources: no raw slice may cut a pair on the JS side.
  assert.doesNotMatch(extensionSource, /text\.slice\(0, limit\)/);
});

test("extension guards stale session callbacks before touching Pi UI", () => {
  assert.match(extensionSource, /type SessionHandle/);
  assert.match(extensionSource, /function isCurrentSession/);
  assert.match(extensionSource, /function safeWithCurrentUi/);
  assert.match(extensionSource, /function beginSession[\s\S]*teardownSessionResources/);
  assert.match(
    extensionSource,
    /onTerminalInput\(\(\s*\w+\s*\)\s*=>\s*\{\s*if\s*\(!isCurrentSession\(\w+,\s*\w+\)\)\s*return undefined;/,
  );
  assert.match(
    extensionSource,
    /setInterval\(\(\)\s*=>\s*\{\s*if\s*\(isCurrentSession\(\w+,\s*\w+\)\)\s*void pasteClipboardChange\(\w+,\s*\w+\);/,
  );
  assert.doesNotMatch(extensionSource, /state\.ctx/);
});
