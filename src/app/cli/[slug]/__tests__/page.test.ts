import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/db", () => ({
  getAgentBySlug: vi.fn(),
}));

import { getAgentBySlug } from "@/lib/db";
import { generateMetadata } from "../page";

const getAgentBySlugMock = vi.mocked(getAgentBySlug);
const METADATA_BASE = "https://vibetrends.dk";

function canonicalOf(meta: Awaited<ReturnType<typeof generateMetadata>>): string | undefined {
  const canonical = meta.alternates?.canonical;
  if (!canonical) return undefined;
  return new URL(canonical.toString(), METADATA_BASE).href;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("/cli/[slug] generateMetadata", () => {
  it("emits the absolute self URL as canonical for a CLI row", async () => {
    getAgentBySlugMock.mockResolvedValue({
      id: "a_1788156548302",
      slug: "rejseplanen-cli",
      name: "rejseplanen-cli",
      category: "CLI",
      description: "CLI til Rejseplanen.",
    } as Awaited<ReturnType<typeof getAgentBySlug>>);

    const meta = await generateMetadata({ params: Promise.resolve({ slug: "rejseplanen-cli" }) });

    expect(canonicalOf(meta)).toBe("https://vibetrends.dk/cli/rejseplanen-cli");
    expect(meta.openGraph?.url).toBe("/cli/rejseplanen-cli");
  });

  it("uses the Danish CLI-tool suffix in the title", async () => {
    getAgentBySlugMock.mockResolvedValue({
      id: "a_1788156548302",
      slug: "rejseplanen-cli",
      name: "rejseplanen-cli",
      category: "CLI",
      description: "CLI til Rejseplanen.",
    } as Awaited<ReturnType<typeof getAgentBySlug>>);

    const meta = await generateMetadata({ params: Promise.resolve({ slug: "rejseplanen-cli" }) });

    expect(meta.title).toEqual({ absolute: "rejseplanen-cli - CLI-tool | vibetrends.dk" });
  });

  it("emits no canonical for an MCP Server row", async () => {
    getAgentBySlugMock.mockResolvedValue({
      id: "a_1",
      slug: "aula-mcp",
      name: "aula-mcp",
      category: "MCP Server",
      description: "MCP-server til Aula.",
    } as Awaited<ReturnType<typeof getAgentBySlug>>);

    const meta = await generateMetadata({ params: Promise.resolve({ slug: "aula-mcp" }) });

    expect(canonicalOf(meta)).toBeUndefined();
  });
});
