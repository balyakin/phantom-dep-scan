import { promises as fs } from "node:fs";
import path from "node:path";

import { DIRECTORY_SKIP_LIST } from "../config/constants";
import { PackageManifest, ScannedPackage, WorkspaceCollection } from "./types";
import { dedupeStrings, getRealPath, isDirectory, pathExists, readPackageManifest } from "./utils";

interface WorkspacePatternSet {
  includePatterns: string[];
  excludePatterns: string[];
}

export async function loadWorkspaceCollection(rootPath: string): Promise<WorkspaceCollection> {
  const resolvedRootPath = path.resolve(rootPath);
  const rootManifestPath = path.join(resolvedRootPath, "package.json");

  if (!(await pathExists(rootManifestPath))) {
    throw new Error("package.json was not found at " + resolvedRootPath);
  }

  const rootManifest = await readPackageManifest(rootManifestPath);
  const rootPackage = createScannedPackage(resolvedRootPath, rootManifestPath, rootManifest, "root");
  const workspacePatterns = await getWorkspacePatterns(resolvedRootPath, rootManifest);
  const workspacePaths = await expandWorkspacePatterns(resolvedRootPath, workspacePatterns);
  const workspacePackages = await Promise.all(
    workspacePaths.map(async (workspacePath) => {
      const manifestPath = path.join(workspacePath, "package.json");
      const manifest = await readPackageManifest(manifestPath);
      return createScannedPackage(workspacePath, manifestPath, manifest, "workspace");
    })
  );
  const nodeModulesPaths = await collectNodeModulesPaths([resolvedRootPath].concat(workspacePaths));

  return {
    rootPackage,
    workspacePackages,
    monorepo: workspacePackages.length > 0,
    nodeModulesPaths
  };
}

export async function discoverInstalledPackages(
  nodeModulesPaths: string[],
  workspacePaths: string[]
): Promise<ScannedPackage[]> {
  const installedPackages = new Map<string, ScannedPackage>();
  const ignoredRealPaths = new Set<string>(await Promise.all(workspacePaths.map((workspacePath) => getRealPath(workspacePath))));

  async function visitNodeModules(nodeModulesPath: string): Promise<void> {
    if (!(await isDirectory(nodeModulesPath))) {
      return;
    }

    const entries = await fs.readdir(nodeModulesPath, { withFileTypes: true });

    await Promise.all(
      entries.map(async (entry) => {
        if (entry.name.startsWith(".")) {
          return;
        }

        const entryPath = path.join(nodeModulesPath, entry.name);

        if (entry.name.startsWith("@")) {
          if (!(entry.isDirectory() || entry.isSymbolicLink())) {
            return;
          }

          const scopedEntries = await fs.readdir(entryPath, { withFileTypes: true });
          await Promise.all(
            scopedEntries.map(async (scopedEntry) => {
              if (!(scopedEntry.isDirectory() || scopedEntry.isSymbolicLink())) {
                return;
              }

              await visitInstalledPackage(path.join(entryPath, scopedEntry.name));
            })
          );
          return;
        }

        if (!(entry.isDirectory() || entry.isSymbolicLink())) {
          return;
        }

        await visitInstalledPackage(entryPath);
      })
    );
  }

  async function visitInstalledPackage(packagePath: string): Promise<void> {
    const manifestPath = path.join(packagePath, "package.json");

    if (!(await pathExists(manifestPath))) {
      return;
    }

    const realPackagePath = await getRealPath(packagePath);

    if (ignoredRealPaths.has(realPackagePath) || installedPackages.has(realPackagePath)) {
      return;
    }

    const manifest = await readPackageManifest(manifestPath);
    const scannedPackage = createScannedPackage(packagePath, manifestPath, manifest, "installed");

    installedPackages.set(realPackagePath, scannedPackage);

    const nestedNodeModulesPath = path.join(packagePath, "node_modules");

    if (await isDirectory(nestedNodeModulesPath)) {
      await visitNodeModules(nestedNodeModulesPath);
    }
  }

  for (const nodeModulesPath of nodeModulesPaths) {
    await visitNodeModules(nodeModulesPath);
  }

  return Array.from(installedPackages.values());
}

function createScannedPackage(
  dirPath: string,
  manifestPath: string,
  manifest: PackageManifest,
  kind: ScannedPackage["kind"]
): ScannedPackage {
  return {
    name: manifest.name || path.basename(dirPath),
    version: manifest.version || null,
    dirPath,
    manifestPath,
    manifest,
    kind,
    declaredByPath: null
  };
}

async function getWorkspacePatterns(rootPath: string, manifest: PackageManifest): Promise<WorkspacePatternSet> {
  const packageJsonPatterns = extractPackageJsonWorkspacePatterns(manifest);
  const pnpmPatterns = await extractPnpmWorkspacePatterns(rootPath);
  const rawPatterns = dedupeStrings(packageJsonPatterns.concat(pnpmPatterns));

  return {
    includePatterns: rawPatterns.filter((pattern) => !pattern.startsWith("!")),
    excludePatterns: rawPatterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1))
  };
}

function extractPackageJsonWorkspacePatterns(manifest: PackageManifest): string[] {
  if (!manifest.workspaces) {
    return [];
  }

  if (Array.isArray(manifest.workspaces)) {
    return manifest.workspaces.filter((pattern) => typeof pattern === "string");
  }

  if (Array.isArray(manifest.workspaces.packages)) {
    return manifest.workspaces.packages.filter((pattern) => typeof pattern === "string");
  }

  return [];
}

async function extractPnpmWorkspacePatterns(rootPath: string): Promise<string[]> {
  const workspaceFilePath = path.join(rootPath, "pnpm-workspace.yaml");

  if (!(await pathExists(workspaceFilePath))) {
    return [];
  }

  const workspaceFileContent = await fs.readFile(workspaceFilePath, "utf8");
  const patterns: string[] = [];
  const lines = workspaceFileContent.split(/\r?\n/u);
  let isPackagesSection = false;

  for (const line of lines) {
    if (/^\s*packages:\s*$/u.test(line)) {
      isPackagesSection = true;
      continue;
    }

    if (!isPackagesSection) {
      continue;
    }

    const patternMatch = line.match(/^\s*-\s*['"]?([^'"]+)['"]?\s*$/u);

    if (patternMatch && patternMatch[1]) {
      patterns.push(patternMatch[1]);
      continue;
    }

    if (/^\S/u.test(line)) {
      break;
    }
  }

  return patterns;
}

async function expandWorkspacePatterns(rootPath: string, workspacePatterns: WorkspacePatternSet): Promise<string[]> {
  const includedPaths = new Set<string>();

  for (const includePattern of workspacePatterns.includePatterns) {
    const matchingPaths = await expandSingleWorkspacePattern(rootPath, includePattern);

    for (const matchingPath of matchingPaths) {
      if (path.resolve(matchingPath) !== path.resolve(rootPath)) {
        includedPaths.add(path.resolve(matchingPath));
      }
    }
  }

  for (const excludePattern of workspacePatterns.excludePatterns) {
    const excludedPaths = await expandSingleWorkspacePattern(rootPath, excludePattern);

    for (const excludedPath of excludedPaths) {
      includedPaths.delete(path.resolve(excludedPath));
    }
  }

  const workspacePaths = Array.from(includedPaths);
  const packageJsonChecks = await Promise.all(
    workspacePaths.map(async (workspacePath) => ({
      workspacePath,
      hasPackageJson: await pathExists(path.join(workspacePath, "package.json"))
    }))
  );

  return packageJsonChecks
    .filter((workspaceCheck) => workspaceCheck.hasPackageJson)
    .map((workspaceCheck) => workspaceCheck.workspacePath)
    .sort((leftPath, rightPath) => leftPath.localeCompare(rightPath));
}

async function expandSingleWorkspacePattern(rootPath: string, pattern: string): Promise<string[]> {
  const normalizedPattern = pattern.replace(/\\/gu, "/").replace(/^\.?\//u, "");
  const pathSegments = normalizedPattern.split("/").filter(Boolean);
  const matches = new Set<string>();

  if (pathSegments.length === 0) {
    return [];
  }

  async function walk(currentPath: string, segmentIndex: number): Promise<void> {
    if (segmentIndex >= pathSegments.length) {
      matches.add(currentPath);
      return;
    }

    const segment = pathSegments[segmentIndex];

    if (segment === "**") {
      await walk(currentPath, segmentIndex + 1);
      const childEntries = await listChildDirectories(currentPath);

      await Promise.all(childEntries.map((childPath) => walk(childPath, segmentIndex)));
      return;
    }

    if (segment.includes("*")) {
      const matcher = createWildcardMatcher(segment);
      const childEntries = await listChildDirectories(currentPath);
      const matchingChildren = childEntries.filter((childPath) => matcher.test(path.basename(childPath)));
      await Promise.all(matchingChildren.map((childPath) => walk(childPath, segmentIndex + 1)));
      return;
    }

    const nextPath = path.join(currentPath, segment);

    if (await isDirectory(nextPath)) {
      await walk(nextPath, segmentIndex + 1);
    }
  }

  await walk(rootPath, 0);
  return Array.from(matches);
}

function createWildcardMatcher(segment: string): RegExp {
  const escapedSegment = segment.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&").replace(/\*/gu, ".*");
  return new RegExp("^" + escapedSegment + "$", "u");
}

async function listChildDirectories(dirPath: string): Promise<string[]> {
  if (!(await isDirectory(dirPath))) {
    return [];
  }

  const dirEntries = await fs.readdir(dirPath, { withFileTypes: true });

  return dirEntries
    .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !shouldSkipWorkspaceDirectory(entry.name))
    .map((entry) => path.join(dirPath, entry.name));
}

function shouldSkipWorkspaceDirectory(dirName: string): boolean {
  return dirName === "node_modules" || DIRECTORY_SKIP_LIST.has(dirName);
}

async function collectNodeModulesPaths(packagePaths: string[]): Promise<string[]> {
  const nodeModulesPaths: string[] = [];

  for (const packagePath of packagePaths) {
    const nodeModulesPath = path.join(packagePath, "node_modules");

    if (await isDirectory(nodeModulesPath)) {
      nodeModulesPaths.push(nodeModulesPath);
    }
  }

  return dedupeStrings(nodeModulesPaths);
}
