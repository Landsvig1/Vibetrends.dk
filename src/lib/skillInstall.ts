// The install command a skill's page shows for its GitHub URL.
//
// No imports on purpose: the client-side ConnectBlock bundles this, and
// scripts/audits/skills.mjs loads it through Node's type stripping, whose ESM
// resolver does not follow extensionless relative imports.

const REPO_ROOT = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/i;
const REPO_FOLDER = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/tree(?:\/[\w.-]+){2,}\/?$/i;

/**
 * Only a trusted https github.com URL becomes a copyable command; anything else
 * (another host, a file or issue page, unexpected characters) returns null.
 *
 * git cannot clone a `/tree/<ref>/<folder>` URL, so a skill that lives in a
 * folder of a larger repo is installed with the skills CLI, which accepts one.
 */
export function skillInstallCommand(githubUrl: string | null | undefined): string | null {
  if (!githubUrl) return null;
  if (githubUrl.split("/").includes("..")) return null;
  if (REPO_FOLDER.test(githubUrl)) return `npx skills add ${githubUrl}`;
  if (REPO_ROOT.test(githubUrl)) return `git clone ${githubUrl}`;
  return null;
}
