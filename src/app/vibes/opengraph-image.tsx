import { renderOgImage, ogSize, ogContentType } from "@/lib/ogImage";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "vibetrends.dk vibes";

export default async function Image() {
  return renderOgImage({ label: "Vibes", title: "Se hvad Danmark bygger med AI", subtitle: "Bliv inspireret, og vis dit eget frem." });
}
