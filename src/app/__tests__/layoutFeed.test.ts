import { describe, it, expect, vi } from "vitest";

vi.mock("next/font/local", () => ({
  default: () => ({ variable: "", className: "" }),
}));
vi.mock("../components/Header", () => ({ default: () => null }));
vi.mock("../components/Footer", () => ({ default: () => null }));
vi.mock("../components/RouteTransitionProvider", () => ({ default: () => null }));
vi.mock("../components/AuthProvider", () => ({ AuthProvider: () => null }));
vi.mock("@/lib/hubContent", () => ({ hiddenNavHrefs: () => [] }));

import { metadata } from "../layout";

describe("root layout metadata", () => {
  it("advertises the RSS feed as an alternate link", () => {
    expect(metadata.alternates?.types).toEqual({
      "application/rss+xml": [{ url: "/feed.xml", title: "Vibetrends.dk" }],
    });
  });
});
