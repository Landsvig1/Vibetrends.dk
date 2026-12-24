import { getCollection } from "@/lib/db";
import { renderOgImage, ogSize, ogContentType } from "@/lib/ogImage";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "vibetrends.dk skills-samling";

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const collection = await getCollection(slug, "da");
  return renderOgImage({
    label: "Samling",
    title: collection?.title ?? "Skills-biblioteket",
    subtitle: collection ? `${collection.skills.length} skills, samlet ét sted.` : undefined,
  });
}
