import { readFileSync } from "node:fs";
import path from "node:path";

interface PackageVersionManifest {
  version?: string;
}

function getVersion(): string {
  const packageJsonPath = path.resolve(__dirname, "..", "..", "package.json");
  const packageJsonContent = readFileSync(packageJsonPath, "utf8");
  const packageJson = JSON.parse(packageJsonContent) as PackageVersionManifest;

  if (!packageJson.version) {
    throw new Error("package.json does not contain a version");
  }

  return packageJson.version;
}

export const VERSION = getVersion();
