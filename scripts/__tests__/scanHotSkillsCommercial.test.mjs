import { describe, it, expect } from "vitest";
import { fetchDocText, commercialHoldReason } from "../scan-hot-skills.mjs";

/**
 * The commercial check must fail closed. A README that could not be fetched is
 * not a README without signals: only a 404 means "absent", anything else holds
 * the row as unchecked.
 */

const response = (status, body = "") => new Response(status === 204 ? null : body, { status });

describe("fetchDocText", () => {
  it("reads a 200 as text", async () => {
    expect(await fetchDocText("u", {}, async () => response(200, "hello"))).toEqual({ state: "ok", text: "hello" });
  });

  it("reads only a 404 as absent", async () => {
    expect(await fetchDocText("u", {}, async () => response(404))).toEqual({ state: "absent" });
  });

  it("reads a 403 as an error", async () => {
    expect(await fetchDocText("u", {}, async () => response(403))).toEqual({ state: "error", detail: "HTTP 403" });
  });

  it("reads a 5xx as an error", async () => {
    expect(await fetchDocText("u", {}, async () => response(503))).toEqual({ state: "error", detail: "HTTP 503" });
  });

  it("reads a timeout as an error", async () => {
    const timeout = async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    expect(await fetchDocText("u", {}, timeout)).toEqual({ state: "error", detail: "timeout" });
  });
});

/** Route fake GitHub responses by URL; each test uses its own repo so caches do not leak. */
const routed = (routes) => async (url) => {
  for (const [needle, make] of routes) if (String(url).includes(needle)) return make();
  return response(404);
};

const row = (repo, slug = "my-skill") => ({
  catalog: { id: `seed_${slug}`, slug, title: slug, repo, githubUrl: `https://github.com/${repo}` },
  entry: { key: `${repo}#${slug}`, slug, repo, score: 1, contributions: [] },
});

const tree = (paths) => () =>
  response(200, JSON.stringify({ tree: paths.map((path) => ({ path, type: "blob" })) }));

describe("commercialHoldReason", () => {
  it("clears a clean row", async () => {
    const reason = await commercialHoldReason(
      row("clean/repo"),
      routed([
        ["/readme", () => response(200, "# A skill")],
        ["/git/trees/", tree(["skills/my-skill/SKILL.md"])],
        ["skills/my-skill/SKILL.md", () => response(200, "Do the thing.")],
      ])
    );
    expect(reason).toBeNull();
  });

  it("holds the row when the README returns 403", async () => {
    const reason = await commercialHoldReason(
      row("forbidden/repo"),
      routed([
        ["/readme", () => response(403)],
        ["/git/trees/", tree(["skills/my-skill/SKILL.md"])],
        ["skills/my-skill/SKILL.md", () => response(200, "Do the thing.")],
      ])
    );
    expect(reason).toBe("could not be checked: README HTTP 403");
  });

  it("holds the row when SKILL.md returns a 5xx", async () => {
    const reason = await commercialHoldReason(
      row("flaky/repo"),
      routed([
        ["/readme", () => response(200, "# A skill")],
        ["/git/trees/", tree(["skills/my-skill/SKILL.md"])],
        ["skills/my-skill/SKILL.md", () => response(502)],
      ])
    );
    expect(reason).toBe("could not be checked: SKILL.md HTTP 502");
  });

  it("holds the row when the tree listing times out", async () => {
    const reason = await commercialHoldReason(
      row("slow/repo"),
      routed([
        ["/readme", () => response(200, "# A skill")],
        [
          "/git/trees/",
          () => {
            throw new DOMException("aborted", "TimeoutError");
          },
        ],
      ])
    );
    expect(reason).toBe("could not be checked: SKILL.md tree timeout");
  });

  it("treats a 404 SKILL.md as absent and decides on the README", async () => {
    const reason = await commercialHoldReason(
      row("docs-light/repo"),
      routed([
        ["/readme", () => response(200, "Get 100 free credits")],
        ["/git/trees/", tree([])],
      ])
    );
    expect(reason).toMatch(/^credits in README: /);
  });
});
