import { describe, it, expect } from "vitest";
import { skillInstallCommand } from "@/lib/skillInstall";

describe("skillInstallCommand", () => {
  it("clones a whole repo", () => {
    expect(skillInstallCommand("https://github.com/x/y")).toBe("git clone https://github.com/x/y");
    expect(skillInstallCommand("https://github.com/x/next.js.git")).toBe("git clone https://github.com/x/next.js.git");
  });

  it("never runs git clone on a folder URL: the skills CLI installs it", () => {
    for (const url of [
      "https://github.com/pbakaus/impeccable/tree/main/plugin/skills/impeccable",
      "https://github.com/vercel/next.js/tree/canary/skills/next-cache-components-adoption",
      "https://github.com/mikkelkrogsholm/dev-skills/tree/main/bun",
    ]) {
      expect(skillInstallCommand(url)).toBe(`npx skills add ${url}`);
    }
  });

  it("gives no command for URLs neither tool can install, or that are unsafe to paste", () => {
    for (const url of [
      undefined,
      null,
      "",
      "https://evil.example.com/x/y",
      "http://github.com/x/y",
      "https://github.com/x",
      "https://github.com/x/y/blob/main/SKILL.md",
      "https://github.com/x/y/issues/1",
      "https://github.com/x/y/tree/main/../../z",
      "https://github.com/x/y/tree/main/a;id",
      "https://github.com/x/y$(id)",
      "https://github.com/x/y --upload-pack=id",
    ]) {
      expect(skillInstallCommand(url), String(url)).toBeNull();
    }
  });
});
