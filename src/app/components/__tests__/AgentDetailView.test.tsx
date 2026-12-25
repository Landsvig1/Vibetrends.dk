import { describe, it, expect, vi } from "vitest";
import type { Agent } from "@/lib/db";

vi.mock("@/lib/db", () => ({ getRelatedAgents: vi.fn() }));
vi.mock("../AgentActionSection", () => ({ default: () => null }));
vi.mock("../ConnectBlock", () => ({ default: () => null }));

import { getRelatedAgents } from "@/lib/db";
import ConnectBlock from "../ConnectBlock";
import AgentDetailView, { RelatedTools } from "../AgentDetailView";

/* eslint-disable @typescript-eslint/no-explicit-any */
function* walk(node: any): Generator<any> {
  if (typeof node === "string") { yield node; return; }
  if (node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const n of node) yield* walk(n); return; }
  yield node;
  yield* walk(node.props?.children);
}
const links = (tree: any) => [...walk(tree)].filter(n => n.props?.href).map(n => n.props.href as string);
const text = (tree: any) => [...walk(tree)].filter(n => typeof n === "string");

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: "1", slug: "aula-api-klient", name: "Aula", developer: "d", category: "CLI",
  description: "desc", installCommand: "npx x", systemPrompt: "", upvotes: 0,
  tags: ["aula", "c&d"], isDanish: true, denmarkSpecific: true, ...over,
});

describe("AgentDetailView tag links", () => {
  it("links each tag to the hub search with an encoded query", () => {
    const hrefs = links(AgentDetailView({ agent: agent(), backHref: "/cli" }));
    expect(hrefs).toContain("/cli?q=aula");
    expect(hrefs).toContain("/cli?q=c%26d");
  });
  it("uses the mcp hub for MCP entries", () => {
    const hrefs = links(AgentDetailView({ agent: agent({ category: "MCP Server" }), backHref: "/mcp" }));
    expect(hrefs).toContain("/mcp?q=aula");
  });
});

// Phones stack in source order, so anything placed first pushes the install
// block down.
describe("AgentDetailView phone order", () => {
  it("puts the install block after the title and before the prompt and related tools", () => {
    const nodes = [...walk(AgentDetailView({ agent: agent({ systemPrompt: "PROMPT" }), backHref: "/cli" }))];
    const title = nodes.findIndex(n => n.type === "h1");
    const install = nodes.findIndex(n => n.type === ConnectBlock);
    expect(title).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(title);
    expect(nodes.indexOf("PROMPT")).toBeGreaterThan(install);
    expect(nodes.findIndex(n => n.type === RelatedTools)).toBeGreaterThan(install);
  });
});

describe("RelatedTools", () => {
  it("renders nothing when there are no related entries", async () => {
    vi.mocked(getRelatedAgents).mockResolvedValue([]);
    expect(await RelatedTools({ agent: agent() })).toBeNull();
  });
  it("links CLI entries to /cli and MCP entries to /mcp", async () => {
    vi.mocked(getRelatedAgents).mockResolvedValue([
      agent({ id: "2", slug: "aula-mcp", name: "Aula MCP", category: "MCP Server" }),
      agent({ id: "3", slug: "other-cli", name: "Other", category: "CLI" }),
    ]);
    const tree = await RelatedTools({ agent: agent() });
    expect(links(tree)).toEqual(["/mcp/aula-mcp", "/cli/other-cli"]);
    expect(text(tree)).toContain("Relaterede tools");
    expect(getRelatedAgents).toHaveBeenCalledWith("1", ["aula", "c&d"], "da");
  });
});
