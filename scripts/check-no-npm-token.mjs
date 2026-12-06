import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FORBIDDEN_PATTERNS = ["secrets.NPM_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN"];

export async function scanWorkflowsDir(workflowsDir) {
  let entries;
  try {
    entries = await fs.readdir(workflowsDir);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { ok: true, matches: [], scannedFiles: 0, workflowsDir };
    }
    throw error;
  }

  const workflowFiles = entries
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();

  const matches = [];
  for (const name of workflowFiles) {
    const filePath = path.join(workflowsDir, name);
    const content = await fs.readFile(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (line.includes(pattern)) {
          matches.push({
            file: filePath,
            name,
            pattern,
            line: index + 1,
          });
          break;
        }
      }
    }
  }

  return {
    ok: matches.length === 0,
    matches,
    scannedFiles: workflowFiles.length,
    workflowsDir,
  };
}

export function formatResult(result) {
  if (result.ok) {
    return `publish:guard ok - scanned ${result.scannedFiles} workflow file(s) in ${result.workflowsDir}; no npm token references found`;
  }

  const details = result.matches
    .map((match) => `- ${match.name}: ${match.pattern} (line ${match.line})`)
    .join("\n");
  return `publish:guard failed - forbidden npm token reference(s) found:\n${details}`;
}

async function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const workflowsDir = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(repoRoot, ".github", "workflows");

  const result = await scanWorkflowsDir(workflowsDir);
  const message = formatResult(result);
  if (result.ok) {
    console.log(message);
    process.exit(0);
  }
  console.error(message);
  process.exit(1);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((error) => {
    console.error(`publish:guard failed - ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
