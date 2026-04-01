import { builtinModules } from "node:module";

import { IssueSeverity } from "../scanner/types";
import { VERSION } from "./version";

export { VERSION };

export const DEFAULT_FAIL_LEVEL = "warning";

export const FAIL_LEVEL_ORDER: Record<IssueSeverity, number> = {
  warning: 1,
  critical: 2,
  radioactive: 3
};

export const SOURCE_EXTENSIONS = new Set([
  ".js",
  ".cjs",
  ".mjs",
  ".jsx",
  ".ts",
  ".cts",
  ".mts",
  ".tsx"
]);

export const DIRECTORY_SKIP_LIST = new Set([
  ".git",
  ".hg",
  ".svn",
  ".yarn",
  ".pnpm-store",
  ".turbo",
  ".next",
  ".nuxt",
  ".cache",
  "coverage",
  "dist",
  "build",
  "tmp",
  "temp"
]);

export const LIFECYCLE_SCRIPT_NAMES = ["preinstall", "install", "postinstall"];

export const NETWORK_SCRIPT_PATTERNS = [
  "curl",
  "wget",
  "fetch(",
  "fetch ",
  "http.request",
  "https.request",
  "XMLHttpRequest",
  "Invoke-WebRequest"
];

export const OBFUSCATION_PATTERNS = [
  "eval(",
  "Buffer.from(",
  "\\x",
  "fromCharCode",
  "atob(",
  "new Function(",
  "String.fromCharCode"
];

export const BASE64_PATTERN = /(?:[A-Za-z0-9+/]{80,}={0,2})/g;

export const BUILTIN_MODULES = new Set(
  builtinModules
    .map((moduleName) => moduleName.replace(/^node:/, ""))
    .concat(builtinModules.map((moduleName) => moduleName.startsWith("node:") ? moduleName : "node:" + moduleName))
);

export const GIT_HOOK_PATH = ".git/hooks/pre-commit";
