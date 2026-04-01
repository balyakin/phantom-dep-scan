import { promises as fs } from "node:fs";
import path from "node:path";

import { PackageManifest } from "./types";

const DEFAULT_CONCURRENCY = 32;

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export async function readJsonFile<TValue>(filePath: string): Promise<TValue> {
  const fileContent = await fs.readFile(filePath, "utf8");
  return JSON.parse(fileContent) as TValue;
}

export async function readPackageManifest(manifestPath: string): Promise<PackageManifest> {
  return readJsonFile<PackageManifest>(manifestPath);
}

export async function readTextFile(filePath: string): Promise<string> {
  return fs.readFile(filePath, "utf8");
}

export async function getRealPath(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function dedupeStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

export async function mapWithConcurrency<TItem, TResult>(
  items: TItem[],
  iteratee: (item: TItem, index: number) => Promise<TResult>,
  concurrency: number = DEFAULT_CONCURRENCY
): Promise<TResult[]> {
  const results = new Array<TResult>(items.length);
  const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < items.length) {
      const currentIndex = cursor;
      cursor += 1;
      results[currentIndex] = await iteratee(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export function normalizePackageSpecifier(specifier: string): string | null {
  if (!specifier) {
    return null;
  }

  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#")) {
    return null;
  }

  if (/^[a-z]+:/i.test(specifier) && !specifier.startsWith("node:")) {
    return null;
  }

  const normalizedSpecifier = specifier.startsWith("node:") ? specifier.slice(5) : specifier;

  if (normalizedSpecifier.startsWith("@")) {
    const segments = normalizedSpecifier.split("/");
    return segments.length >= 2 ? segments.slice(0, 2).join("/") : normalizedSpecifier;
  }

  return normalizedSpecifier.split("/")[0];
}

export function getPackageDisplayName(packageName: string, packageVersion: string | null): string {
  return packageVersion ? packageName + "@" + packageVersion : packageName;
}

export function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}
