import { renderOgImage, ogSize, ogContentType } from "@/lib/ogImage";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "vibetrends.dk Agent Guide";

export default async function Image() {
  return renderOgImage({ title: "Agent Guide", subtitle: "Til agenter: læs, hent, bidrag." });
}
