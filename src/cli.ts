import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";

import { DEFAULT_FAIL_LEVEL, GIT_HOOK_PATH } from "./config/constants";
import { formatFixSummary, formatHookSummary, formatHumanReport, formatJsonReport } from "./reporter";
import { scanProject, shouldFailScan } from "./scanner/phantom";
import { CliOptions, DependencySection, IssueSeverity, ScanResult } from "./scanner/types";
import { isDirectory, pathExists, readJsonFile } from "./scanner/utils";

const HELP_TEXT = [
  "Usage: phantom-dep-scan [options] [path]",
  "",
  "Options:",
  "  --fix                    Auto-remove safe phantom dependencies from package.json",
  "  --install-hook           Install as a pre-commit git hook",
  "  --registry-check         Enable npm registry metadata checks",
  "  --json                   Output results as JSON for CI/CD",
  "  --no-dev                 Skip devDependencies",
  "  --allowlist <packages>   Comma-separated list of packages to ignore",
  "  --fail-on <level>        Exit with code 1 on: radioactive, critical, warning",
  "  --help                   Show this help message",
  "  --version                Show the current version"
].join("\n");

const VALID_FAIL_LEVELS: IssueSeverity[] = ["warning", "critical", "radioactive"];

interface ParsedArgs {
  mode: "scan" | "help" | "version";
  options: CliOptions;
}

interface FixOutcome {
  installCommand: string | null;
  manifestCount: number;
  removedCount: number;
}

interface HookInstallResult {
  hookPath: string;
  hookStatus: "installed" | "unchanged";
}

interface PackageVersionManifest {
  version?: string;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsedArgs = parseArgs(argv);

  if (parsedArgs.mode === "help") {
    process.stdout.write(HELP_TEXT + "\n");
    return 0;
  }

  if (parsedArgs.mode === "version") {
    const packageJson = await readJsonFile<PackageVersionManifest>(path.join(__dirname, "..", "package.json")).catch(
      async () => {
        return readJsonFile<PackageVersionManifest>(path.join(process.cwd(), "package.json"));
      }
    );

    process.stdout.write((packageJson.version || "0.0.0") + "\n");
    return 0;
  }

  const cliOptions = parsedArgs.options;

  if (cliOptions.installHook) {
    const hookInstallResult = await installGitHook(cliOptions.targetPath);

    if (cliOptions.json) {
      process.stdout.write(
        JSON.stringify(
          {
            hookPath: hookInstallResult.hookPath,
            status: hookInstallResult.hookStatus
          },
          null,
          2
        ) + "\n"
      );
    } else {
      process.stdout.write(formatHookSummary(hookInstallResult.hookPath, hookInstallResult.hookStatus) + "\n");
    }

    return 0;
  }

  let scanResult = await scanProject({
    rootPath: cliOptions.targetPath,
    allowlist: cliOptions.allowlist,
    includeDevDependencies: cliOptions.includeDevDependencies,
    enableRegistryCheck: cliOptions.enableRegistryCheck
  });

  if (cliOptions.fix && scanResult.fixOperations.length > 0) {
    const fixOutcome = await applyFixes(scanResult);

    if (!cliOptions.json) {
      process.stdout.write(
        formatFixSummary(fixOutcome.removedCount, fixOutcome.manifestCount, fixOutcome.installCommand) + "\n\n"
      );
    }

    scanResult = await scanProject({
      rootPath: cliOptions.targetPath,
      allowlist: cliOptions.allowlist,
      includeDevDependencies: cliOptions.includeDevDependencies,
      enableRegistryCheck: cliOptions.enableRegistryCheck
    });
  }

  const output = cliOptions.json ? formatJsonReport(scanResult) : formatHumanReport(scanResult);
  process.stdout.write(output + "\n");

  return shouldFailScan(scanResult.findings, cliOptions.failOn) ? 1 : 0;
}

function parseArgs(argv: string[]): ParsedArgs {
  const cliOptions: CliOptions = {
    targetPath: process.cwd(),
    fix: false,
    installHook: false,
    enableRegistryCheck: false,
    json: false,
    includeDevDependencies: true,
    allowlist: [],
    failOn: DEFAULT_FAIL_LEVEL as IssueSeverity
  };
  let pathWasSet = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      return {
        mode: "help",
        options: cliOptions
      };
    }

    if (arg === "--version" || arg === "-v") {
      return {
        mode: "version",
        options: cliOptions
      };
    }

    if (arg === "--fix") {
      cliOptions.fix = true;
      continue;
    }

    if (arg === "--install-hook") {
      cliOptions.installHook = true;
      continue;
    }

    if (arg === "--registry-check") {
      cliOptions.enableRegistryCheck = true;
      continue;
    }

    if (arg === "--json") {
      cliOptions.json = true;
      continue;
    }

    if (arg === "--no-dev") {
      cliOptions.includeDevDependencies = false;
      continue;
    }

    if (arg === "--allowlist" || arg.startsWith("--allowlist=")) {
      const allowlistValue = arg === "--allowlist" ? argv[index + 1] : arg.split("=")[1];

      if (!allowlistValue) {
        throw new Error("--allowlist requires a comma-separated value");
      }

      if (arg === "--allowlist") {
        index += 1;
      }

      cliOptions.allowlist = cliOptions.allowlist.concat(
        allowlistValue
          .split(",")
          .map((packageName) => packageName.trim())
          .filter(Boolean)
      );
      continue;
    }

    if (arg === "--fail-on" || arg.startsWith("--fail-on=")) {
      const failOnValue = arg === "--fail-on" ? argv[index + 1] : arg.split("=")[1];

      if (!failOnValue) {
        throw new Error("--fail-on requires one of: radioactive, critical, warning");
      }

      if (arg === "--fail-on") {
        index += 1;
      }

      if (!VALID_FAIL_LEVELS.includes(failOnValue as IssueSeverity)) {
        throw new Error("--fail-on must be one of: radioactive, critical, warning");
      }

      cliOptions.failOn = failOnValue as IssueSeverity;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error("Unknown option: " + arg);
    }

    if (pathWasSet) {
      throw new Error("Only one target path is supported");
    }

    cliOptions.targetPath = path.resolve(arg);
    pathWasSet = true;
  }

  return {
    mode: "scan",
    options: cliOptions
  };
}

async function applyFixes(scanResult: ScanResult): Promise<FixOutcome> {
  const operationsByManifest = new Map<string, FixOperationSummary>();

  for (const fixOperation of scanResult.fixOperations) {
    const existingSummary = operationsByManifest.get(fixOperation.manifestPath);

    if (existingSummary) {
      existingSummary.sections.push({
        dependencySection: fixOperation.dependencySection,
        packageName: fixOperation.packageName
      });
      continue;
    }

    operationsByManifest.set(fixOperation.manifestPath, {
      manifestPath: fixOperation.manifestPath,
      sections: [
        {
          dependencySection: fixOperation.dependencySection,
          packageName: fixOperation.packageName
        }
      ]
    });
  }

  let removedCount = 0;

  for (const operationSummary of operationsByManifest.values()) {
    const manifestText = await fs.readFile(operationSummary.manifestPath, "utf8");
    const manifest = JSON.parse(manifestText) as Record<string, unknown>;

    for (const sectionSummary of operationSummary.sections) {
      const dependencyBucket = manifest[sectionSummary.dependencySection] as Record<string, string> | undefined;

      if (dependencyBucket && sectionSummary.packageName in dependencyBucket) {
        delete dependencyBucket[sectionSummary.packageName];
        removedCount += 1;
      }
    }

    const updatedManifestText = applyManifestTextChanges(manifestText, manifest, operationSummary.sections);

    await fs.writeFile(operationSummary.manifestPath, updatedManifestText, "utf8");
  }

  const installCommand = removedCount > 0 ? await reinstallDependencies(scanResult.rootPath) : null;

  return {
    installCommand,
    manifestCount: operationsByManifest.size,
    removedCount
  };
}

async function reinstallDependencies(rootPath: string): Promise<string | null> {
  const installCommand = await detectInstallCommand(rootPath);

  if (!installCommand) {
    return null;
  }

  await runCommand(installCommand.command, installCommand.args, rootPath);
  return [installCommand.command].concat(installCommand.args).join(" ");
}

async function detectInstallCommand(rootPath: string): Promise<{ command: string; args: string[] } | null> {
  if (await pathExists(path.join(rootPath, "pnpm-lock.yaml"))) {
    return {
      command: "pnpm",
      args: ["install"]
    };
  }

  if (await pathExists(path.join(rootPath, "yarn.lock"))) {
    return {
      command: "yarn",
      args: ["install"]
    };
  }

  if (
    (await pathExists(path.join(rootPath, "package-lock.json")))
    || (await pathExists(path.join(rootPath, "npm-shrinkwrap.json")))
    || (await pathExists(path.join(rootPath, "package.json")))
  ) {
    return {
      command: "npm",
      args: ["install"]
    };
  }

  return null;
}

async function installGitHook(targetPath: string): Promise<HookInstallResult> {
  const gitRootPath = await findGitRoot(targetPath);

  if (!gitRootPath) {
    throw new Error("Unable to find a .git directory for hook installation");
  }

  const hookPath = path.join(gitRootPath, GIT_HOOK_PATH);
  const hookDirPath = path.dirname(hookPath);
  const hookContent = [
    "#!/bin/sh",
    "npx --yes=false phantom-dep-scan --fail-on warning",
    "status=$?",
    "if [ $status -ne 0 ]; then",
    "  printf '\\nphantom-dep-scan blocked this commit.\\n'",
    "fi",
    "exit $status"
  ].join("\n");

  await fs.mkdir(hookDirPath, { recursive: true });
  const existingHookContent = await fs.readFile(hookPath, "utf8").catch(() => null);

  if (existingHookContent !== null) {
    const normalizedExistingHookContent = existingHookContent.trim();
    const normalizedHookContent = hookContent.trim();

    if (normalizedExistingHookContent !== normalizedHookContent) {
      throw new Error("A pre-commit hook already exists at " + hookPath + ". Merge the Phantom hook manually");
    }

    await fs.chmod(hookPath, 0o755);

    return {
      hookPath,
      hookStatus: "unchanged"
    };
  }

  await fs.writeFile(hookPath, hookContent + "\n", "utf8");
  await fs.chmod(hookPath, 0o755);

  return {
    hookPath,
    hookStatus: "installed"
  };
}

async function findGitRoot(startPath: string): Promise<string | null> {
  let currentPath = path.resolve(startPath);

  if (!(await isDirectory(currentPath))) {
    currentPath = path.dirname(currentPath);
  }

  while (true) {
    if (await isDirectory(path.join(currentPath, ".git"))) {
      return currentPath;
    }

    const parentPath = path.dirname(currentPath);

    if (parentPath === currentPath) {
      return null;
    }

    currentPath = parentPath;
  }
}

function runCommand(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit"
    });

    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(command + " exited with code " + code));
    });
  });
}

function applyManifestTextChanges(
  manifestText: string,
  manifest: Record<string, unknown>,
  sections: Array<{
    dependencySection: DependencySection;
    packageName: string;
  }>
): string {
  const updatedSections = new Set(sections.map((section) => section.dependencySection));
  let updatedManifestText = manifestText;

  for (const dependencySection of updatedSections) {
    const dependencyBucket = manifest[dependencySection] as Record<string, string> | undefined;
    const sectionRange = findTopLevelObjectRange(updatedManifestText, dependencySection);

    if (!sectionRange) {
      continue;
    }

    updatedManifestText = updatedManifestText.slice(0, sectionRange.valueStart)
      + renderDependencySection(dependencyBucket || {}, sectionRange)
      + updatedManifestText.slice(sectionRange.valueEnd);
  }

  return updatedManifestText;
}

function renderDependencySection(
  dependencyBucket: Record<string, string>,
  sectionRange: TopLevelObjectRange
): string {
  const dependencyNames = Object.keys(dependencyBucket);

  if (dependencyNames.length === 0) {
    return "{}";
  }

  const entryLines = dependencyNames.map((dependencyName, index) => {
    const dependencyValue = JSON.stringify(dependencyBucket[dependencyName]);
    const suffix = index === dependencyNames.length - 1 ? "" : ",";

    return sectionRange.entryIndent + JSON.stringify(dependencyName) + ": " + dependencyValue + suffix;
  });

  return "{"
    + sectionRange.newline
    + entryLines.join(sectionRange.newline)
    + sectionRange.newline
    + sectionRange.closingIndent
    + "}";
}

function findTopLevelObjectRange(manifestText: string, propertyName: string): TopLevelObjectRange | null {
  let depth = 0;
  let index = 0;
  let inString = false;
  let escaped = false;

  while (index < manifestText.length) {
    const currentChar = manifestText[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (currentChar === "\\") {
        escaped = true;
      } else if (currentChar === "\"") {
        inString = false;
      }

      index += 1;
      continue;
    }

    if (currentChar === "\"") {
      const stringEnd = findStringEnd(manifestText, index);
      const stringValue = JSON.parse(manifestText.slice(index, stringEnd + 1)) as string;

      if (depth === 1 && stringValue === propertyName) {
        let cursor = skipWhitespace(manifestText, stringEnd + 1);

        if (manifestText[cursor] !== ":") {
          index = stringEnd + 1;
          continue;
        }

        cursor = skipWhitespace(manifestText, cursor + 1);

        if (manifestText[cursor] !== "{") {
          index = stringEnd + 1;
          continue;
        }

        const closingBraceIndex = findMatchingBrace(manifestText, cursor);
        const propertyLineStart = Math.max(manifestText.lastIndexOf("\n", index - 1), manifestText.lastIndexOf("\r", index - 1)) + 1;
        const propertyIndent = manifestText.slice(propertyLineStart, index).match(/^[ \t]*/u)?.[0] || "";
        const sectionText = manifestText.slice(cursor, closingBraceIndex + 1);
        const newline = manifestText.includes("\r\n") ? "\r\n" : "\n";
        const entryIndentMatch = sectionText.match(new RegExp(escapeRegExp(newline) + "([ \\t]+)\"", "u"));
        const entryIndent = entryIndentMatch ? entryIndentMatch[1] : propertyIndent + detectIndentUnit(manifestText);
        const closingIndentMatch = sectionText.match(new RegExp(escapeRegExp(newline) + "([ \\t]*)\\}$", "u"));
        const closingIndent = closingIndentMatch ? closingIndentMatch[1] : propertyIndent;

        return {
          valueEnd: closingBraceIndex + 1,
          valueStart: cursor,
          closingIndent,
          entryIndent,
          newline
        };
      }

      index = stringEnd + 1;
      continue;
    }

    if (currentChar === "{") {
      depth += 1;
    } else if (currentChar === "}") {
      depth -= 1;
    }

    index += 1;
  }

  return null;
}

function findStringEnd(text: string, startIndex: number): number {
  let index = startIndex + 1;
  let escaped = false;

  while (index < text.length) {
    const currentChar = text[index];

    if (escaped) {
      escaped = false;
    } else if (currentChar === "\\") {
      escaped = true;
    } else if (currentChar === "\"") {
      return index;
    }

    index += 1;
  }

  throw new Error("Unable to locate the end of a JSON string");
}

function findMatchingBrace(text: string, startIndex: number): number {
  let depth = 0;
  let index = startIndex;
  let inString = false;
  let escaped = false;

  while (index < text.length) {
    const currentChar = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (currentChar === "\\") {
        escaped = true;
      } else if (currentChar === "\"") {
        inString = false;
      }

      index += 1;
      continue;
    }

    if (currentChar === "\"") {
      inString = true;
      index += 1;
      continue;
    }

    if (currentChar === "{") {
      depth += 1;
    } else if (currentChar === "}") {
      depth -= 1;

      if (depth === 0) {
        return index;
      }
    }

    index += 1;
  }

  throw new Error("Unable to locate the end of a JSON object");
}

function skipWhitespace(text: string, startIndex: number): number {
  let index = startIndex;

  while (index < text.length && /\s/u.test(text[index])) {
    index += 1;
  }

  return index;
}

function detectIndentUnit(text: string): string {
  const indentMatches = text.match(/^[ \t]+(?=")/gmu) || [];

  for (const indentMatch of indentMatches) {
    if (indentMatch.includes("\t")) {
      return "\t";
    }

    if (indentMatch.length > 0) {
      return " ".repeat(indentMatch.length);
    }
  }

  return "  ";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

interface FixOperationSummary {
  manifestPath: string;
  sections: Array<{
    dependencySection: DependencySection;
    packageName: string;
  }>;
}

interface TopLevelObjectRange {
  valueStart: number;
  valueEnd: number;
  newline: string;
  entryIndent: string;
  closingIndent: string;
}
