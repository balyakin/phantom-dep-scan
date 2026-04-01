export type DependencySection = "dependencies" | "devDependencies" | "optionalDependencies";

export type FindingKind = "phantom" | "registry";

export type IssueSeverity = "warning" | "critical" | "radioactive";

export type PackageKind = "root" | "workspace" | "installed";

export interface PackageManifest {
  name?: string;
  version?: string;
  private?: boolean;
  main?: string;
  module?: string;
  types?: string;
  typings?: string;
  bin?: string | Record<string, string>;
  files?: string[];
  workspaces?: string[] | { packages?: string[] };
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  exports?: unknown;
}

export interface ScanRequest {
  rootPath: string;
  allowlist: string[];
  includeDevDependencies: boolean;
  enableRegistryCheck: boolean;
}

export interface ScannedPackage {
  name: string;
  version: string | null;
  dirPath: string;
  manifestPath: string;
  manifest: PackageManifest;
  kind: PackageKind;
  declaredByPath: string | null;
}

export interface WorkspaceCollection {
  rootPackage: ScannedPackage;
  workspacePackages: ScannedPackage[];
  monorepo: boolean;
  nodeModulesPaths: string[];
}

export interface LifecycleIndicator {
  category: "network" | "obfuscation";
  match: string;
  source: "command" | "file";
  location: string;
}

export interface LifecycleScript {
  name: string;
  command: string;
}

export interface LifecycleAnalysis {
  hasLifecycleHook: boolean;
  scripts: LifecycleScript[];
  indicators: LifecycleIndicator[];
  referencedFiles: string[];
}

export interface RegistryAnalysis {
  checked: boolean;
  publishedAt: string | null;
  packageAgeDays: number | null;
  hasTrustedPublisher: boolean | null;
  suspiciousMaintainers: string[];
  signals: string[];
}

export interface Finding {
  kind: FindingKind;
  severity: IssueSeverity;
  packageName: string;
  packageVersion: string | null;
  declaredByName: string;
  declaredByVersion: string | null;
  declaredByPath: string;
  dependencySection: DependencySection;
  packagePath: string | null;
  fixable: boolean;
  summary: string;
  details: string[];
  lifecycle: LifecycleAnalysis | null;
  registry: RegistryAnalysis | null;
}

export interface FixOperation {
  packageName: string;
  dependencySection: DependencySection;
  manifestPath: string;
}

export interface ScanStats {
  durationMs: number;
  workspaceCount: number;
  projectPackageCount: number;
  installedPackageCount: number;
  dependenciesChecked: number;
  devDependenciesChecked: number;
  allowlistedCount: number;
}

export interface ScanResult {
  rootPath: string;
  monorepo: boolean;
  findings: Finding[];
  stats: ScanStats;
  fixOperations: FixOperation[];
}

export interface CliOptions {
  targetPath: string;
  fix: boolean;
  installHook: boolean;
  enableRegistryCheck: boolean;
  json: boolean;
  includeDevDependencies: boolean;
  allowlist: string[];
  failOn: IssueSeverity;
}
