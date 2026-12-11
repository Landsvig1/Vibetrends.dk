import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Vibe detail page: the description sits above the screenshot, and the
 * screenshot links to the project's live site when it has one. demoUrl is
 * optional ("" when unset), and an empty href would reopen this same page in
 * a new tab, so without a demoUrl there must be no link at all.
 */

vi.mock("@/lib/db", () => ({
  getProjectBySlug: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
}));

vi.mock("next/image", () => ({
  // Drop next/image-only props so they don't land on the <img>.
  default: (props: Record<string, unknown>) => {
    const rest = { ...props };
    delete rest.fill;
    delete rest.priority;
    // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
    return <img {...rest} />;
  },
}));

// A marker element, so the tests can see where the share button sits and how
// large its icon is without rendering the client component.
vi.mock("@/app/components/ShareButton", () => ({
  default: ({ iconClassName }: { iconClassName?: string }) => (
    <span data-share-button="" data-icon-class={iconClassName ?? ""} />
  ),
}));

import { getProjectBySlug } from "@/lib/db";
import { ShowcaseProjectContent } from "../page";

const getProjectBySlugMock = vi.mocked(getProjectBySlug);

function makeProject(overrides: Partial<{ demoUrl: string }> = {}) {
  return {
    id: "1",
    slug: "panoptik",
    title: "Panoptik",
    author: "someone",
    description: "A dashboard that watches everything.",
    tools: ["Next.js"],
    prompts: [],
    upvotes: 3,
    demoUrl: "https://panoptik.example.com",
    githubUrl: "https://github.com/example/panoptik",
    imageUrl: "https://example.com/shot.png",
    createdAt: "2026-01-01T00:00:00Z",
    isDanish: false,
    denmarkSpecific: false,
    ...overrides,
  };
}

async function render() {
  const tree = await ShowcaseProjectContent({ params: Promise.resolve({ slug: "panoptik" }) });
  return renderToStaticMarkup(tree);
}

describe("vibe detail page", () => {
  beforeEach(() => {
    getProjectBySlugMock.mockReset();
  });

  it("links the screenshot to the live site in a new tab", async () => {
    getProjectBySlugMock.mockResolvedValue(makeProject());
    const html = await render();

    const screenshotLink = html.match(/<a[^>]*aria-label="Besøg Panoptik[^"]*"[^>]*>[\s\S]*?<\/a>/);
    expect(screenshotLink).not.toBeNull();
    expect(screenshotLink![0]).toContain('href="https://panoptik.example.com"');
    expect(screenshotLink![0]).toContain('target="_blank"');
    expect(screenshotLink![0]).toContain('src="https://example.com/shot.png"');
  });

  it("places the description above the screenshot", async () => {
    getProjectBySlugMock.mockResolvedValue(makeProject());
    const html = await render();

    // Match the paragraph, not the JSON-LD script, which also carries the text.
    const descAt = html.indexOf(">A dashboard that watches everything.</p>");
    const shotAt = html.indexOf('src="https://example.com/shot.png"');
    expect(descAt).toBeGreaterThan(-1);
    expect(shotAt).toBeGreaterThan(descAt);
  });

  it("has exactly one h1, with the title, before the section heading", async () => {
    getProjectBySlugMock.mockResolvedValue(makeProject());
    const html = await render();

    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*>Panoptik<\/h1>/);
    expect(html.indexOf("<h1")).toBeLessThan(html.indexOf("<h2"));
  });

  it("renders no link to an empty demoUrl", async () => {
    getProjectBySlugMock.mockResolvedValue(makeProject({ demoUrl: "" }));
    const html = await render();

    expect(html).not.toContain('href=""');
    expect(html).not.toContain("Besøg Panoptik");
    expect(html).toContain('src="https://example.com/shot.png"');
    // Sharing doesn't depend on a live site.
    expect(html).toContain("data-share-button");
  });

  it("has no separate live demo button; the screenshot is the way there", async () => {
    getProjectBySlugMock.mockResolvedValue(makeProject());
    const html = await render();

    expect(html).not.toContain("Besøg Live Demo");
    expect(html.match(/href="https:\/\/panoptik\.example\.com"/g)).toHaveLength(1);
  });

  it("overlays one double-size share button on the screenshot, outside the link", async () => {
    getProjectBySlugMock.mockResolvedValue(makeProject());
    const html = await render();

    expect(html.match(/data-share-button/g)).toHaveLength(1);
    expect(html).toContain('data-icon-class="h-10 w-10"');

    // A button nested in a link is invalid HTML: it must sit after the
    // screenshot link closes, and before the content that follows it.
    const linkEnd = html.indexOf("</a>", html.indexOf('aria-label="Besøg Panoptik'));
    const shareAt = html.indexOf("data-share-button");
    expect(linkEnd).toBeGreaterThan(-1);
    expect(shareAt).toBeGreaterThan(linkEnd);
  });

  it("shows no tools card and no GitHub link under the screenshot", async () => {
    getProjectBySlugMock.mockResolvedValue(makeProject());
    const html = await render();

    expect(html).not.toContain("Teknologier");
    expect(html).not.toContain("Next.js");
    expect(html).not.toContain("github.com/example/panoptik");
  });
});
