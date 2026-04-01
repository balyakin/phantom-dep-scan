import path from "node:path";

import {
  BASE64_PATTERN,
  LIFECYCLE_SCRIPT_NAMES,
  NETWORK_SCRIPT_PATTERNS,
  OBFUSCATION_PATTERNS,
  SOURCE_EXTENSIONS
} from "../config/constants";
import { LifecycleAnalysis, LifecycleIndicator, LifecycleScript, PackageManifest } from "./types";
import { isDirectory, pathExists, readTextFile } from "./utils";

const SCRIPT_FILE_EXTENSIONS = [".js", ".cjs", ".mjs", ".ts", ".cts", ".mts", ".sh", ".ps1", ".cmd", ".bat"];
const COMMAND_TOKENS = /(?:node|bun|tsx|ts-node|sh|bash|zsh|pwsh|powershell|python|python3)\s+([^\s;&|]+)/gu;
const DIRECT_FILE_TOKEN = /(?:^|[\s;&|])((?:\.{1,2}\/|scripts\/)[^\s;&|]+)/gu;

export async function analyzeLifecycleScripts(
  packageDir: string,
  manifest: PackageManifest
): Promise<LifecycleAnalysis> {
  const scripts = getLifecycleScripts(manifest);

  if (scripts.length === 0) {
    return {
      hasLifecycleHook: false,
      scripts: [],
      indicators: [],
      referencedFiles: []
    };
  }

  const referencedFiles = new Set<string>();
  const indicators: LifecycleIndicator[] = [];

  for (const script of scripts) {
    indicators.push.apply(indicators, collectIndicators(script.command, "command", script.name));

    const scriptFiles = await resolveScriptFiles(packageDir, script.command);

    for (const scriptFile of scriptFiles) {
      referencedFiles.add(scriptFile);

      const fileContent = await readTextFile(scriptFile);
      indicators.push.apply(
        indicators,
        collectIndicators(fileContent, "file", path.relative(packageDir, scriptFile) || path.basename(scriptFile))
      );
    }
  }

  return {
    hasLifecycleHook: true,
    scripts,
    indicators: dedupeIndicators(indicators),
    referencedFiles: Array.from(referencedFiles).sort((leftPath, rightPath) => leftPath.localeCompare(rightPath))
  };
}

function getLifecycleScripts(manifest: PackageManifest): LifecycleScript[] {
  const availableScripts = manifest.scripts || {};

  return LIFECYCLE_SCRIPT_NAMES
    .map((scriptName) => {
      const command = availableScripts[scriptName];
      return command ? { name: scriptName, command } : null;
    })
    .filter((script): script is LifecycleScript => script !== null);
}

function collectIndicators(content: string, source: LifecycleIndicator["source"], location: string): LifecycleIndicator[] {
  const lowerCaseContent = content.toLowerCase();
  const indicators: LifecycleIndicator[] = [];

  for (const pattern of NETWORK_SCRIPT_PATTERNS) {
    if (lowerCaseContent.includes(pattern.toLowerCase())) {
      indicators.push({
        category: "network",
        match: pattern,
        source,
        location
      });
    }
  }

  for (const pattern of OBFUSCATION_PATTERNS) {
    if (content.includes(pattern)) {
      indicators.push({
        category: "obfuscation",
        match: pattern,
        source,
        location
      });
    }
  }

  BASE64_PATTERN.lastIndex = 0;

  if (BASE64_PATTERN.test(content)) {
    indicators.push({
      category: "obfuscation",
      match: "base64-string",
      source,
      location
    });
  }

  return indicators;
}

async function resolveScriptFiles(packageDir: string, command: string): Promise<string[]> {
  const candidateTokens = new Set<string>();

  for (const match of command.matchAll(COMMAND_TOKENS)) {
    if (match[1]) {
      candidateTokens.add(match[1]);
    }
  }

  for (const match of command.matchAll(DIRECT_FILE_TOKEN)) {
    if (match[1]) {
      candidateTokens.add(match[1]);
    }
  }

  const resolvedFiles: string[] = [];

  for (const token of candidateTokens) {
    const normalizedToken = stripShellToken(token);

    if (!normalizedToken) {
      continue;
    }

    const resolvedFile = await resolveCandidateFile(packageDir, normalizedToken);

    if (resolvedFile) {
      resolvedFiles.push(resolvedFile);
    }
  }

  return Array.from(new Set(resolvedFiles));
}

function stripShellToken(token: string): string {
  return token.trim().replace(/^['"]|['"]$/gu, "").replace(/[);,]+$/gu, "");
}

async function resolveCandidateFile(packageDir: string, token: string): Promise<string | null> {
  const absoluteTokenPath = path.resolve(packageDir, token);
  const candidatePaths = [absoluteTokenPath];

  if (!path.extname(absoluteTokenPath)) {
    for (const fileExtension of SCRIPT_FILE_EXTENSIONS) {
      candidatePaths.push(absoluteTokenPath + fileExtension);
    }
  }

  for (const candidatePath of candidatePaths) {
    if (SOURCE_EXTENSIONS.has(path.extname(candidatePath)) || SCRIPT_FILE_EXTENSIONS.includes(path.extname(candidatePath))) {
      if ((await pathExists(candidatePath)) && !(await isDirectory(candidatePath))) {
        return candidatePath;
      }
    }
  }

  return null;
}

function dedupeIndicators(indicators: LifecycleIndicator[]): LifecycleIndicator[] {
  const indicatorMap = new Map<string, LifecycleIndicator>();

  for (const indicator of indicators) {
    const key = indicator.category + ":" + indicator.match + ":" + indicator.source + ":" + indicator.location;
    indicatorMap.set(key, indicator);
  }

  return Array.from(indicatorMap.values());
}
