import https from "node:https";

import { VERSION } from "../config/constants";
import { RegistryAnalysis } from "./types";

const REGISTRY_BASE_URL = "https://registry.npmjs.org/";
const RECENT_PACKAGE_DAYS_THRESHOLD = 7;
const SUSPICIOUS_EMAIL_DOMAINS = ["pm.me", "proton.me", "protonmail.com", "tuta.com", "tutanota.com"];

interface RegistryPackument {
  maintainers?: Array<{ email?: string; name?: string }>;
  time?: Record<string, string>;
  versions?: Record<string, RegistryVersionMetadata>;
  "dist-tags"?: Record<string, string>;
}

interface RegistryVersionMetadata {
  dist?: {
    attestations?: unknown;
    provenance?: unknown;
    signatures?: unknown;
  };
  maintainers?: Array<{ email?: string; name?: string }>;
}

export async function analyzeRegistryPackage(
  packageName: string,
  packageVersion: string | null
): Promise<RegistryAnalysis> {
  if (!packageVersion) {
    return {
      checked: false,
      publishedAt: null,
      packageAgeDays: null,
      hasTrustedPublisher: null,
      suspiciousMaintainers: [],
      signals: []
    };
  }

  try {
    const registryUrl = REGISTRY_BASE_URL + encodeURIComponent(packageName);
    const packument = await fetchJson<RegistryPackument>(registryUrl);
    const versionMetadata = packument.versions && packument.versions[packageVersion] ? packument.versions[packageVersion] : null;
    const publishedAt = packument.time && packument.time[packageVersion] ? packument.time[packageVersion] : null;
    const packageAgeDays = publishedAt ? getPackageAgeDays(publishedAt) : null;
    const hasTrustedPublisher = versionMetadata ? detectTrustedPublisher(versionMetadata) : null;
    const suspiciousMaintainers = collectSuspiciousMaintainers(packument, versionMetadata);
    const signals: string[] = [];

    if (packageAgeDays !== null && packageAgeDays < RECENT_PACKAGE_DAYS_THRESHOLD) {
      signals.push("Published " + packageAgeDays + " day(s) ago");
    }

    if (hasTrustedPublisher === false) {
      signals.push("No Trusted Publisher attestation found");
    }

    if (suspiciousMaintainers.length > 0) {
      signals.push("Suspicious maintainer email domain: " + suspiciousMaintainers.join(", "));
    }

    return {
      checked: true,
      publishedAt,
      packageAgeDays,
      hasTrustedPublisher,
      suspiciousMaintainers,
      signals
    };
  } catch {
    return {
      checked: false,
      publishedAt: null,
      packageAgeDays: null,
      hasTrustedPublisher: null,
      suspiciousMaintainers: [],
      signals: []
    };
  }
}

function fetchJson<TValue>(requestUrl: string): Promise<TValue> {
  const url = new URL(requestUrl);

  if (url.protocol !== "https:") {
    return Promise.reject(new Error("npm registry redirects must remain on https"));
  }

  return new Promise<TValue>((resolve, reject) => {
    https
      .get(
        url,
        {
          headers: {
            Accept: "application/json",
            "User-Agent": "phantom-dep-scan/" + VERSION
          }
        },
        (response) => {
          if (!response.statusCode) {
            reject(new Error("npm registry response did not contain a status code"));
            return;
          }

          if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
            const redirectUrl = new URL(response.headers.location, url);

            if (redirectUrl.protocol !== "https:") {
              reject(new Error("npm registry redirect target must use https"));
              return;
            }

            fetchJson<TValue>(redirectUrl.toString()).then(resolve, reject);
            return;
          }

          if (response.statusCode >= 400) {
            reject(new Error("npm registry request failed with status " + response.statusCode));
            return;
          }

          let payload = "";

          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            payload += chunk;
          });
          response.on("end", () => {
            try {
              resolve(JSON.parse(payload) as TValue);
            } catch (error) {
              reject(error);
            }
          });
        }
      )
      .on("error", reject);
  });
}

function getPackageAgeDays(publishedAt: string): number | null {
  const publishedTimestamp = Date.parse(publishedAt);

  if (Number.isNaN(publishedTimestamp)) {
    return null;
  }

  const millisecondsPerDay = 24 * 60 * 60 * 1000;

  return Math.floor((Date.now() - publishedTimestamp) / millisecondsPerDay);
}

function detectTrustedPublisher(versionMetadata: RegistryVersionMetadata): boolean {
  const distMetadata = versionMetadata.dist;

  if (!distMetadata) {
    return false;
  }

  return Boolean(distMetadata.attestations || distMetadata.provenance || distMetadata.signatures);
}

function collectSuspiciousMaintainers(
  packument: RegistryPackument,
  versionMetadata: RegistryVersionMetadata | null
): string[] {
  const maintainers = versionMetadata && versionMetadata.maintainers ? versionMetadata.maintainers : packument.maintainers || [];
  const suspiciousEmails = new Set<string>();

  for (const maintainer of maintainers) {
    if (!maintainer.email) {
      continue;
    }

    const emailParts = maintainer.email.split("@");

    if (emailParts.length !== 2) {
      continue;
    }

    const emailDomain = emailParts[1].toLowerCase();

    if (SUSPICIOUS_EMAIL_DOMAINS.includes(emailDomain)) {
      suspiciousEmails.add(maintainer.email);
    }
  }

  return Array.from(suspiciousEmails.values()).sort((leftEmail, rightEmail) => leftEmail.localeCompare(rightEmail));
}
