import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clipText, loadScreenshot, renderOgImage, titleFontSize } from "../ogImage";

const SHOT = "https://example-ref.supabase.co/storage/v1/object/public/vibes-thumbnails/a.png";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

beforeEach(() => vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example-ref.supabase.co"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("clipText", () => {
  it("cuts at a word boundary, never mid-word", () => {
    expect(clipText("animate, typeset og layout, også til", 34)).toBe("animate, typeset og layout, også…");
  });
  it("leaves text that fits alone", () => {
    expect(clipText("Kort tekst.", 20)).toBe("Kort tekst.");
  });
});

describe("titleFontSize", () => {
  it("sets short titles large and shrinks for a long unbroken name", () => {
    expect(titleFontSize("Zod")).toBe(120);
    expect(titleFontSize("vercel-react-best-practices")).toBeLessThan(60);
  });
  // Both ran past the 412px text column of the screenshot card at one step up.
  it("allows for wide capitals and long compounds in a narrow column", () => {
    expect(titleFontSize("GodOst", 412, 200)).toBeLessThan(120);
    expect(titleFontSize("Spillekortmarked", 412, 200)).toBeLessThan(54);
  });
});

describe("loadScreenshot", () => {
  it("returns a data URI for an allowed png", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(PNG))));
    expect(await loadScreenshot(SHOT)).toMatch(/^data:image\/png;base64,/);
  });
  it("never fetches a host next/image would refuse", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await loadScreenshot("https://evil.example/a.png")).toBeNull();
    expect(await loadScreenshot("/images/autonewsletter.jpg")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("returns null on an error status, a network failure or an unsupported format", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 404 })));
    expect(await loadScreenshot(SHOT)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("timeout"))));
    expect(await loadScreenshot(SHOT)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("RIFF0000WEBP")));
    expect(await loadScreenshot(SHOT)).toBeNull();
  });
});

describe("renderOgImage", () => {
  it("still renders a card when the screenshot cannot be loaded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 500 })));
    const res = await renderOgImage({ title: "Zoqi", imageUrl: SHOT });
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.subarray(0, 4).toString("hex")).toBe("89504e47");
  });
});
