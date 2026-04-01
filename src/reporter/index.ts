import path from "node:path";

import { VERSION } from "../config/constants";
import { Finding, IssueSeverity, ScanResult } from "../scanner/types";
import { getPackageDisplayName } from "../scanner/utils";

const ANSI = {
  blue: "\u001b[34m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  green: "\u001b[32m",
  red: "\u001b[31m",
  reset: "\u001b[0m",
  yellow: "\u001b[33m"
};

const SEVERITY_STYLES: Record<IssueSeverity, { color: string; icon: string; label: string }> = {
  warning: {
    color: ANSI.yellow,
    icon: "⚠️",
    label: "WARNING"
  },
  critical: {
    color: ANSI.red,
    icon: "🚨",
    label: "CRITICAL"
  },
  radioactive: {
    color: ANSI.red,
    icon: "☢️",
    label: "RADIOACTIVE"
  }
};

export function formatHumanReport(scanResult: ScanResult): string {
  const severityCounts = getSeverityCounts(scanResult.findings);
  const lines = [
    ANSI.bold + "🛡️  phantom-dep-scan v" + VERSION + ANSI.reset + " " + ANSI.dim + "(Zero-dep scanner)" + ANSI.reset,
    formatScanLine(scanResult),
    "",
    ANSI.green + "✅ " + scanResult.stats.dependenciesChecked + " dependencies checked in " + scanResult.stats.durationMs + "ms" + ANSI.reset,
    formatDevDependencyLine(scanResult)
  ];

  if (scanResult.findings.length === 0) {
    lines.push("");
    lines.push(ANSI.green + "✅ No phantom dependencies or registry anomalies detected" + ANSI.reset);
    return lines.join("\n");
  }

  lines.push("");
  lines.push(ANSI.red + "🚨 THREATS DETECTED:" + ANSI.reset);
  lines.push("");

  for (const finding of scanResult.findings) {
    lines.push.apply(lines, formatFinding(scanResult.rootPath, finding));
    lines.push("");
  }

  lines.push(
    "📊 Summary: "
      + severityCounts.radioactive
      + " radioactive, "
      + severityCounts.critical
      + " critical, "
      + severityCounts.warning
      + " warning"
  );

  return lines.join("\n");
}

export function formatJsonReport(scanResult: ScanResult): string {
  return JSON.stringify(scanResult, null, 2);
}

export function formatFixSummary(removedCount: number, manifestCount: number, installCommand: string | null): string {
  const lines = [
    ANSI.green
      + "✅ Auto-fix removed "
      + removedCount
      + " safe phantom dependenc"
      + (removedCount === 1 ? "y" : "ies")
      + " across "
      + manifestCount
      + " manifest"
      + (manifestCount === 1 ? "" : "s")
      + ANSI.reset
  ];

  if (installCommand) {
    lines.push(ANSI.dim + "↻ Reinstalled dependencies with `" + installCommand + "`" + ANSI.reset);
  }

  return lines.join("\n");
}

export function formatHookSummary(hookPath: string, hookStatus: "installed" | "unchanged"): string {
  const message = hookStatus === "installed"
    ? "✅ Installed pre-commit hook at "
    : "✅ Pre-commit hook already installed at ";

  return ANSI.green + message + hookPath + ANSI.reset;
}

function formatScanLine(scanResult: ScanResult): string {
  if (scanResult.monorepo) {
    return "Scanning "
      + scanResult.rootPath
      + " "
      + ANSI.dim
      + "(Monorepo detected: " + scanResult.stats.workspaceCount + " workspaces)"
      + ANSI.reset
      + "...";
  }

  return "Scanning " + scanResult.rootPath + "...";
}

function formatDevDependencyLine(scanResult: ScanResult): string {
  const allowlistSegment = scanResult.stats.allowlistedCount > 0
    ? " (" + scanResult.stats.allowlistedCount + " allowlisted)"
    : "";

  return ANSI.green
    + "✅ "
    + scanResult.stats.devDependenciesChecked
    + " dev-dependencies checked"
    + allowlistSegment
    + ANSI.reset;
}

function formatFinding(rootPath: string, finding: Finding): string[] {
  const style = SEVERITY_STYLES[finding.severity];
  const packageDisplayName = getPackageDisplayName(finding.packageName, finding.packageVersion);
  const bodyLines = finding.details.slice();

  if (finding.packagePath) {
    bodyLines.push("Path: " + toRelativePath(rootPath, finding.packagePath));
  }

  bodyLines.push("Declared in: " + toRelativePath(rootPath, finding.declaredByPath));

  if (finding.severity === "radioactive") {
    bodyLines.push("=> ACTION REQUIRED: Remove immediately and audit system!");
  } else if (finding.severity === "warning" && finding.fixable) {
    bodyLines.push("Tip: Run `phantom-dep-scan --fix` to remove it automatically.");
  }

  const lines = [
    "  "
      + style.icon
      + "  "
      + style.color
      + style.label.padEnd(11, " ")
      + ANSI.reset
      + " "
      + ANSI.bold
      + packageDisplayName
      + ANSI.reset
  ];

  for (let index = 0; index < bodyLines.length; index += 1) {
    const prefix = index === bodyLines.length - 1 ? "└─ " : "├─ ";
    lines.push("                 " + prefix + bodyLines[index]);
  }

  return lines;
}

function getSeverityCounts(findings: Finding[]): Record<IssueSeverity, number> {
  return findings.reduce<Record<IssueSeverity, number>>(
    (counts, finding) => {
      counts[finding.severity] += 1;
      return counts;
    },
    {
      warning: 0,
      critical: 0,
      radioactive: 0
    }
  );
}

function toRelativePath(rootPath: string, targetPath: string): string {
  const relativePath = path.relative(rootPath, targetPath);
  return relativePath || ".";
}
