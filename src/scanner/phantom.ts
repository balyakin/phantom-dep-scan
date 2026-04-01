import { promises as fs } from "node:fs";
import path from "node:path";

import { DEFAULT_ALLOWLIST_EXACT, DEFAULT_ALLOWLIST_PREFIXES } from "../allowlist/default";
import { BUILTIN_MODULES, DIRECTORY_SKIP_LIST, FAIL_LEVEL_ORDER, SOURCE_EXTENSIONS } from "../config/constants";
import { analyzeLifecycleScripts } from "./lifecycle";
import { analyzeRegistryPackage } from "./registry";
import {
  DependencySection,
  Finding,
  FixOperation,
  IssueSeverity,
  LifecycleAnalysis,
  PackageManifest,
  PackageKind,
  RegistryAnalysis,
  ScanRequest,
  ScanResult,
  ScannedPackage
} from "./types";
import {
  dedupeStrings,
  getPackageDisplayName,
  isDirectory,
  mapWithConcurrency,
  normalizePackageSpecifier,
  pathExists,
  readPackageManifest,
  readTextFile
} from "./utils";
import { discoverInstalledPackages, loadWorkspaceCollection } from "./workspaces";

interface DependencyEntry {
  name: string;
  versionRange: string;
  section: DependencySection;
}

interface DependencyScanAnalysis {
  allowlistedCount: number;
  dependenciesChecked: number;
  devDependenciesChecked: number;
  finding: Finding | null;
  fixOperation: FixOperation | null;
}

interface PackageScanAnalysis {
  allowlistedCount: number;
  dependenciesChecked: number;
  devDependenciesChecked: number;
  findings: Finding[];
  fixOperations: FixOperation[];
}

interface RegistryFindingResult {
  registryKey: string;
  finding: Finding;
}

const INSTALLED_PACKAGE_SKIP_DIRS = new Set([".github", "benchmark", "benchmarks", "doc", "docs", "example", "examples", "test", "tests"]);
const PACKAGE_SCAN_CONCURRENCY = 12;
const DEPENDENCY_SCAN_CONCURRENCY = 16;

export async function scanProject(scanRequest: ScanRequest): Promise<ScanResult> {
  const scanStartedAt = Date.now();
  const workspaceCollection = await loadWorkspaceCollection(scanRequest.rootPath);
  const workspacePaths = [workspaceCollection.rootPackage.dirPath].concat(
    workspaceCollection.workspacePackages.map((workspacePackage) => workspacePackage.dirPath)
  );
  const installedPackages = await discoverInstalledPackages(workspaceCollection.nodeModulesPaths, workspacePaths);
  const packagesToAnalyze = [workspaceCollection.rootPackage]
    .concat(workspaceCollection.workspacePackages)
    .concat(installedPackages);
  const projectPackages = [workspaceCollection.rootPackage].concat(workspaceCollection.workspacePackages);
  const packageImportCache = new Map<string, Promise<Set<string>>>();
  const packageManifestCache = new Map<string, Promise<PackageManifest | null>>();
  const registryCache = new Map<string, ReturnType<typeof analyzeRegistryPackage>>();
  const findings: Finding[] = [];
  const fixKeySet = new Set<string>();
  const fixOperations: FixOperation[] = [];
  let dependenciesChecked = 0;
  let devDependenciesChecked = 0;
  let allowlistedCount = 0;

  const packageAnalyses = await mapWithConcurrency(
    packagesToAnalyze,
    async (scannedPackage) => {
      return analyzePackageDependencies(
        scannedPackage,
        scanRequest,
        packageImportCache,
        packageManifestCache,
        registryCache
      );
    },
    PACKAGE_SCAN_CONCURRENCY
  );

  for (const packageAnalysis of packageAnalyses) {
    allowlistedCount += packageAnalysis.allowlistedCount;
    dependenciesChecked += packageAnalysis.dependenciesChecked;
    devDependenciesChecked += packageAnalysis.devDependenciesChecked;
    findings.push.apply(findings, packageAnalysis.findings);

    for (const fixOperation of packageAnalysis.fixOperations) {
      const fixKey = fixOperation.manifestPath + ":" + fixOperation.dependencySection + ":" + fixOperation.packageName;

      if (!fixKeySet.has(fixKey)) {
        fixKeySet.add(fixKey);
        fixOperations.push(fixOperation);
      }
    }
  }

  if (scanRequest.enableRegistryCheck) {
    const directRegistryFindings = await collectDirectRegistryFindings(
      projectPackages,
      scanRequest,
      findings,
      registryCache,
      packageManifestCache
    );

    findings.push.apply(findings, directRegistryFindings);
  }

  const durationMs = Date.now() - scanStartedAt;

  return {
    rootPath: path.resolve(scanRequest.rootPath),
    monorepo: workspaceCollection.monorepo,
    findings: sortFindings(findings),
    stats: {
      durationMs,
      workspaceCount: workspaceCollection.workspacePackages.length,
      projectPackageCount: projectPackages.length,
      installedPackageCount: installedPackages.length,
      dependenciesChecked,
      devDependenciesChecked,
      allowlistedCount
    },
    fixOperations
  };
}

export function shouldFailScan(findings: Finding[], failOn: IssueSeverity): boolean {
  const threshold = FAIL_LEVEL_ORDER[failOn];
  const highestSeverity = findings.reduce<number>((currentHighest, finding) => {
    return Math.max(currentHighest, FAIL_LEVEL_ORDER[finding.severity]);
  }, 0);

  return highestSeverity >= threshold;
}

async function getImportedPackages(
  scannedPackage: ScannedPackage,
  packageImportCache: Map<string, Promise<Set<string>>>
): Promise<Set<string>> {
  const cacheKey = scannedPackage.dirPath + ":" + scannedPackage.kind;

  if (packageImportCache.has(cacheKey)) {
    return packageImportCache.get(cacheKey) || Promise.resolve(new Set<string>());
  }

  const importPromise = (async () => {
    const sourceFiles = await collectSourceFiles(scannedPackage.dirPath, scannedPackage.kind);
    const imports = new Set<string>();
    const fileContents = await mapWithConcurrency(sourceFiles, async (sourceFilePath) => {
      try {
        return await readTextFile(sourceFilePath);
      } catch {
        return "";
      }
    });

    for (const fileContent of fileContents) {
      const packageNames = extractImportedPackages(fileContent);

      for (const packageName of packageNames) {
        imports.add(packageName);
      }
    }

    return imports;
  })();

  packageImportCache.set(cacheKey, importPromise);
  return importPromise;
}

async function collectSourceFiles(packageDir: string, packageKind: PackageKind): Promise<string[]> {
  const collectedFiles: string[] = [];

  async function walk(dirPath: string): Promise<void> {
    const dirEntries = await fs.readdir(dirPath, { withFileTypes: true });

    await Promise.all(
      dirEntries.map(async (dirEntry) => {
        if (dirEntry.name === "node_modules") {
          return;
        }

        if (dirEntry.isDirectory()) {
          if (shouldSkipDirectory(dirEntry.name, packageKind)) {
            return;
          }

          await walk(path.join(dirPath, dirEntry.name));
          return;
        }

        if (!dirEntry.isFile()) {
          return;
        }

        const fileExtension = path.extname(dirEntry.name);

        if (SOURCE_EXTENSIONS.has(fileExtension)) {
          collectedFiles.push(path.join(dirPath, dirEntry.name));
        }
      })
    );
  }

  await walk(packageDir);
  return collectedFiles;
}

function shouldSkipDirectory(dirName: string, packageKind: PackageKind): boolean {
  if (DIRECTORY_SKIP_LIST.has(dirName)) {
    return true;
  }

  return packageKind === "installed" && INSTALLED_PACKAGE_SKIP_DIRS.has(dirName);
}

function extractImportedPackages(fileContent: string): string[] {
  const sanitizedContent = fileContent.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/^\s*\/\/.*$/gmu, " ");
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[^"'`]+?\s+from\s+)?["'`]([^"'`]+)["'`]/gu,
    /\bexport\s+(?:type\s+)?(?:[^"'`]+?\s+from\s+)?["'`]([^"'`]+)["'`]/gu,
    /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/gu,
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/gu,
    /\brequire\.resolve\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/gu
  ];
  const importedPackages = new Set<string>();

  for (const pattern of patterns) {
    for (const match of sanitizedContent.matchAll(pattern)) {
      if (!match[1]) {
        continue;
      }

      const normalizedPackageName = normalizePackageSpecifier(match[1]);

      if (!normalizedPackageName || BUILTIN_MODULES.has(normalizedPackageName)) {
        continue;
      }

      importedPackages.add(normalizedPackageName);
    }
  }

  return Array.from(importedPackages.values());
}

function getDependencyEntries(
  manifest: PackageManifest,
  includeDevDependencies: boolean,
  packageKind: PackageKind
): DependencyEntry[] {
  const dependencyEntries = collectDependencySectionEntries("dependencies", manifest.dependencies || {}).concat(
    collectDependencySectionEntries("optionalDependencies", manifest.optionalDependencies || {})
  );

  if (includeDevDependencies && packageKind !== "installed") {
    dependencyEntries.push.apply(
      dependencyEntries,
      collectDependencySectionEntries("devDependencies", manifest.devDependencies || {})
    );
  }

  return dependencyEntries.sort((leftEntry, rightEntry) => {
    if (leftEntry.section === rightEntry.section) {
      return leftEntry.name.localeCompare(rightEntry.name);
    }

    return leftEntry.section.localeCompare(rightEntry.section);
  });
}

function collectDependencySectionEntries(
  section: DependencySection,
  dependencies: Record<string, string>
): DependencyEntry[] {
  return Object.keys(dependencies).map((dependencyName) => ({
    name: dependencyName,
    versionRange: dependencies[dependencyName],
    section
  }));
}

function shouldIgnoreDependency(dependencyEntry: DependencyEntry, userAllowlist: string[]): boolean {
  if (BUILTIN_MODULES.has(dependencyEntry.name)) {
    return true;
  }

  if (dependencyEntry.name.startsWith("@types/")) {
    return true;
  }

  if (userAllowlist.includes(dependencyEntry.name)) {
    return true;
  }

  if (dependencyEntry.section === "devDependencies") {
    if (DEFAULT_ALLOWLIST_EXACT.has(dependencyEntry.name)) {
      return true;
    }

    if (DEFAULT_ALLOWLIST_PREFIXES.some((prefix) => dependencyEntry.name.startsWith(prefix))) {
      return true;
    }
  }

  return false;
}

function shouldIgnoreBinaryDependency(
  dependencyManifest: PackageManifest | null,
  lifecycleAnalysis: LifecycleAnalysis | null
): boolean {
  return Boolean(dependencyManifest && dependencyManifest.bin && !(lifecycleAnalysis && lifecycleAnalysis.hasLifecycleHook));
}

async function resolveDependencyPackagePath(packageDir: string, dependencyName: string): Promise<string | null> {
  const dependencyPathSegments = dependencyName.split("/");
  let currentPath = packageDir;

  while (true) {
    const candidatePath = path.join(currentPath, "node_modules", ...dependencyPathSegments);

    if (await isDirectory(candidatePath)) {
      return candidatePath;
    }

    const parentPath = path.dirname(currentPath);

    if (parentPath === currentPath) {
      return null;
    }

    currentPath = parentPath;
  }
}

async function getDependencyManifest(
  dependencyPackagePath: string | null,
  packageManifestCache: Map<string, Promise<PackageManifest | null>>
): Promise<PackageManifest | null> {
  if (!dependencyPackagePath) {
    return null;
  }

  if (packageManifestCache.has(dependencyPackagePath)) {
    return packageManifestCache.get(dependencyPackagePath) || Promise.resolve(null);
  }

  const manifestPromise = (async () => {
    const manifestPath = path.join(dependencyPackagePath, "package.json");

    if (!(await pathExists(manifestPath))) {
      return null;
    }

    return readPackageManifest(manifestPath);
  })();

  packageManifestCache.set(dependencyPackagePath, manifestPromise);
  return manifestPromise;
}

function classifySeverity(lifecycleAnalysis: LifecycleAnalysis | null): IssueSeverity {
  if (!lifecycleAnalysis || !lifecycleAnalysis.hasLifecycleHook) {
    return "warning";
  }

  return lifecycleAnalysis.indicators.length > 0 ? "radioactive" : "critical";
}

function createPhantomFinding(
  scannedPackage: ScannedPackage,
  dependencyEntry: DependencyEntry,
  dependencyVersion: string | null,
  packagePath: string | null,
  lifecycleAnalysis: LifecycleAnalysis | null,
  severity: IssueSeverity,
  registryAnalysis: RegistryAnalysis | null
): Finding {
  const packageDisplayName = getPackageDisplayName(dependencyEntry.name, dependencyVersion);
  const ownerDisplayName = getPackageDisplayName(scannedPackage.name, scannedPackage.version);
  const details = ["Issue: Not imported anywhere in source code"];

  if (lifecycleAnalysis && lifecycleAnalysis.hasLifecycleHook) {
    const scriptNames = lifecycleAnalysis.scripts.map((script) => script.name).join(", ");
    details.push("Lifecycle: " + scriptNames + " hook detected");

    if (lifecycleAnalysis.referencedFiles.length > 0) {
      details.push(
        "Script files: "
          + lifecycleAnalysis.referencedFiles
            .slice(0, 3)
            .map((scriptFilePath) => path.basename(scriptFilePath))
            .join(", ")
      );
    }

    if (lifecycleAnalysis.indicators.length > 0) {
      const indicatorSummary = dedupeStrings(lifecycleAnalysis.indicators.map((indicator) => indicator.match)).join(", ");
      details.push("Payload: Install-time hook matched " + indicatorSummary);
    }
  }

  details.push("Added by: " + ownerDisplayName + " (" + dependencyEntry.section + ")");

  if (registryAnalysis && registryAnalysis.signals.length > 0) {
    details.push("Registry: " + registryAnalysis.signals.join("; "));
  }

  return {
    kind: "phantom",
    severity,
    packageName: dependencyEntry.name,
    packageVersion: dependencyVersion,
    declaredByName: scannedPackage.name,
    declaredByVersion: scannedPackage.version,
    declaredByPath: scannedPackage.manifestPath,
    dependencySection: dependencyEntry.section,
    packagePath,
    fixable: severity === "warning" && scannedPackage.kind !== "installed",
    summary: severity === "radioactive"
      ? packageDisplayName + " is a phantom dependency with an install-time payload"
      : severity === "critical"
        ? packageDisplayName + " is a phantom dependency with an install-time hook"
        : packageDisplayName + " is declared but never imported",
    details,
    lifecycle: lifecycleAnalysis,
    registry: registryAnalysis
  };
}

async function collectDirectRegistryFindings(
  projectPackages: ScannedPackage[],
  scanRequest: ScanRequest,
  existingFindings: Finding[],
  registryCache: Map<string, ReturnType<typeof analyzeRegistryPackage>>,
  packageManifestCache: Map<string, Promise<PackageManifest | null>>
): Promise<Finding[]> {
  const phantomFindingKeys = new Set(
    existingFindings.map((finding) => finding.declaredByPath + ":" + finding.dependencySection + ":" + finding.packageName)
  );
  const registryFindingGroups = await mapWithConcurrency(
    projectPackages,
    async (projectPackage) => {
      const dependencyEntries = getDependencyEntries(
        projectPackage.manifest,
        scanRequest.includeDevDependencies,
        projectPackage.kind
      );

      return mapWithConcurrency(
        dependencyEntries,
        async (dependencyEntry) => {
          const registryKey = projectPackage.manifestPath + ":" + dependencyEntry.section + ":" + dependencyEntry.name;

          if (phantomFindingKeys.has(registryKey) || shouldIgnoreDependency(dependencyEntry, scanRequest.allowlist)) {
            return null;
          }

          const resolvedDependencyPackagePath = await resolveDependencyPackagePath(projectPackage.dirPath, dependencyEntry.name);
          const dependencyManifest = await getDependencyManifest(resolvedDependencyPackagePath, packageManifestCache);
          const dependencyVersion = dependencyManifest && dependencyManifest.version ? dependencyManifest.version : null;
          const registryAnalysis = await getRegistryAnalysis(dependencyEntry.name, dependencyVersion, registryCache);

          if (!registryAnalysis || registryAnalysis.signals.length === 0) {
            return null;
          }

          return {
            registryKey,
            finding: {
              kind: "registry",
              severity: classifyRegistrySeverity(registryAnalysis),
              packageName: dependencyEntry.name,
              packageVersion: dependencyVersion,
              declaredByName: projectPackage.name,
              declaredByVersion: projectPackage.version,
              declaredByPath: projectPackage.manifestPath,
              dependencySection: dependencyEntry.section,
              packagePath: resolvedDependencyPackagePath,
              fixable: false,
              summary: getPackageDisplayName(dependencyEntry.name, dependencyVersion) + " triggered registry risk heuristics",
              details: registryAnalysis.signals.map((signal) => "Registry: " + signal).concat(
                "Declared by: " + getPackageDisplayName(projectPackage.name, projectPackage.version) + " (" + dependencyEntry.section + ")"
              ),
              lifecycle: null,
              registry: registryAnalysis
            }
          } as RegistryFindingResult;
        },
        DEPENDENCY_SCAN_CONCURRENCY
      );
    },
    PACKAGE_SCAN_CONCURRENCY
  );
  const findings: Finding[] = [];
  const seenRegistryKeys = new Set<string>();

  for (const registryFindingGroup of registryFindingGroups) {
    for (const registryFinding of registryFindingGroup) {
      if (!registryFinding || seenRegistryKeys.has(registryFinding.registryKey)) {
        continue;
      }

      seenRegistryKeys.add(registryFinding.registryKey);
      findings.push(registryFinding.finding);
    }
  }

  return findings;
}

function classifyRegistrySeverity(registryAnalysis: RegistryAnalysis): IssueSeverity {
  return registryAnalysis.signals.length >= 3 ? "critical" : "warning";
}

function getRegistryAnalysis(
  packageName: string,
  packageVersion: string | null,
  registryCache: Map<string, ReturnType<typeof analyzeRegistryPackage>>
): Promise<RegistryAnalysis | null> {
  if (!packageVersion) {
    return Promise.resolve(null);
  }

  const cacheKey = packageName + "@" + packageVersion;

  if (!registryCache.has(cacheKey)) {
    registryCache.set(cacheKey, analyzeRegistryPackage(packageName, packageVersion));
  }

  return registryCache.get(cacheKey) || Promise.resolve(null);
}

function sortFindings(findings: Finding[]): Finding[] {
  return findings.sort((leftFinding, rightFinding) => {
    const severityDifference = FAIL_LEVEL_ORDER[rightFinding.severity] - FAIL_LEVEL_ORDER[leftFinding.severity];

    if (severityDifference !== 0) {
      return severityDifference;
    }

    return leftFinding.packageName.localeCompare(rightFinding.packageName);
  });
}

async function analyzePackageDependencies(
  scannedPackage: ScannedPackage,
  scanRequest: ScanRequest,
  packageImportCache: Map<string, Promise<Set<string>>>,
  packageManifestCache: Map<string, Promise<PackageManifest | null>>,
  registryCache: Map<string, ReturnType<typeof analyzeRegistryPackage>>
): Promise<PackageScanAnalysis> {
  const dependencyEntries = getDependencyEntries(scannedPackage.manifest, scanRequest.includeDevDependencies, scannedPackage.kind);
  const importedPackages = await getImportedPackages(scannedPackage, packageImportCache);
  const dependencyAnalyses = await mapWithConcurrency(
    dependencyEntries,
    async (dependencyEntry) => {
      return analyzeDependencyEntry(
        scannedPackage,
        dependencyEntry,
        importedPackages,
        scanRequest,
        packageManifestCache,
        registryCache
      );
    },
    DEPENDENCY_SCAN_CONCURRENCY
  );
  const findings: Finding[] = [];
  const fixOperations: FixOperation[] = [];
  let allowlistedCount = 0;
  let dependenciesChecked = 0;
  let devDependenciesChecked = 0;

  for (const dependencyAnalysis of dependencyAnalyses) {
    allowlistedCount += dependencyAnalysis.allowlistedCount;
    dependenciesChecked += dependencyAnalysis.dependenciesChecked;
    devDependenciesChecked += dependencyAnalysis.devDependenciesChecked;

    if (dependencyAnalysis.finding) {
      findings.push(dependencyAnalysis.finding);
    }

    if (dependencyAnalysis.fixOperation) {
      fixOperations.push(dependencyAnalysis.fixOperation);
    }
  }

  return {
    allowlistedCount,
    dependenciesChecked,
    devDependenciesChecked,
    findings,
    fixOperations
  };
}

async function analyzeDependencyEntry(
  scannedPackage: ScannedPackage,
  dependencyEntry: DependencyEntry,
  importedPackages: Set<string>,
  scanRequest: ScanRequest,
  packageManifestCache: Map<string, Promise<PackageManifest | null>>,
  registryCache: Map<string, ReturnType<typeof analyzeRegistryPackage>>
): Promise<DependencyScanAnalysis> {
  const dependencyCheckedCounts = getDependencyCheckedCounts(dependencyEntry.section);

  if (shouldIgnoreDependency(dependencyEntry, scanRequest.allowlist)) {
    return {
      allowlistedCount: 1,
      dependenciesChecked: dependencyCheckedCounts.dependenciesChecked,
      devDependenciesChecked: dependencyCheckedCounts.devDependenciesChecked,
      finding: null,
      fixOperation: null
    };
  }

  if (importedPackages.has(dependencyEntry.name)) {
    return {
      allowlistedCount: 0,
      dependenciesChecked: dependencyCheckedCounts.dependenciesChecked,
      devDependenciesChecked: dependencyCheckedCounts.devDependenciesChecked,
      finding: null,
      fixOperation: null
    };
  }

  const resolvedDependencyPackagePath = await resolveDependencyPackagePath(scannedPackage.dirPath, dependencyEntry.name);
  const dependencyManifest = await getDependencyManifest(resolvedDependencyPackagePath, packageManifestCache);
  const lifecycleAnalysis = dependencyManifest && resolvedDependencyPackagePath
    ? await analyzeLifecycleScripts(resolvedDependencyPackagePath, dependencyManifest)
    : null;

  if (shouldIgnoreBinaryDependency(dependencyManifest, lifecycleAnalysis)) {
    return {
      allowlistedCount: 1,
      dependenciesChecked: dependencyCheckedCounts.dependenciesChecked,
      devDependenciesChecked: dependencyCheckedCounts.devDependenciesChecked,
      finding: null,
      fixOperation: null
    };
  }

  const severity = classifySeverity(lifecycleAnalysis);
  const dependencyVersion = dependencyManifest && dependencyManifest.version ? dependencyManifest.version : null;
  const packagePath = resolvedDependencyPackagePath || null;
  const registryAnalysis = scanRequest.enableRegistryCheck
    ? await getRegistryAnalysis(dependencyEntry.name, dependencyVersion, registryCache)
    : null;
  const finding = createPhantomFinding(
    scannedPackage,
    dependencyEntry,
    dependencyVersion,
    packagePath,
    lifecycleAnalysis,
    severity,
    registryAnalysis
  );

  return {
    allowlistedCount: 0,
    dependenciesChecked: dependencyCheckedCounts.dependenciesChecked,
    devDependenciesChecked: dependencyCheckedCounts.devDependenciesChecked,
    finding,
    fixOperation: finding.fixable
      ? {
        packageName: finding.packageName,
        dependencySection: finding.dependencySection,
        manifestPath: finding.declaredByPath
      }
      : null
  };
}

function getDependencyCheckedCounts(
  dependencySection: DependencySection
): { dependenciesChecked: number; devDependenciesChecked: number } {
  if (dependencySection === "devDependencies") {
    return {
      dependenciesChecked: 0,
      devDependenciesChecked: 1
    };
  }

  return {
    dependenciesChecked: 1,
    devDependenciesChecked: 0
  };
}
