import { renderOgImage, ogSize, ogContentType } from "@/lib/ogImage";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "vibetrends.dk: AI-tools til dig og dine agenter";

export default async function Image() {
  return renderOgImage({
    title: "Gode AI-tools. Selv agenter henter dem her.",
    subtitle: "Skills, MCP-servere og CLI-tools der virker.",
  });
}
