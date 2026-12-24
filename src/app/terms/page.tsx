import type { Metadata } from "next";
import { entityMetadata } from "@/lib/seo";

export async function generateMetadata(): Promise<Metadata> {
  return entityMetadata({
    title: "Brugervilkår",
    description: "Brugervilkår og ansvarsfraskrivelse for vibetrends.dk.",
    path: "/terms",
    // Setting openGraph drops the root card, so name it.
    image: "/opengraph-image",
    lang: "da",
  });
}

export default async function TermsPage() {
  return (
    <div className="max-w-3xl mx-auto space-y-8 py-8">
      <div className="space-y-4">
        <h1 className="text-3xl font-extrabold tracking-tight text-foreground md:text-4xl">
          Brugervilkår for <span className="text-accent-primary">vibetrends.dk</span>
        </h1>
        <p className="text-text-secondary text-sm">Sidst opdateret: 16. juni 2026</p>
      </div>

      <div className="text-text-secondary space-y-6 text-sm leading-relaxed">
        <section className="space-y-3">
          <h2 className="text-xl font-bold text-foreground">1. Platformens formål</h2>
          <p>
            Vibetrends.dk fungerer som et uafhængigt udstillingsvindue (showcase), diskussionsforum og samlingssted for AI-udvikling. Formålet er at fremme deling af viden, prompts og eksempler samt formidle kontakt mellem AI-specialister og relevante parter.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-bold text-foreground">2. Ansvarsfraskrivelse</h2>
          <p>
            Al interaktion, aftaleindgåelse og handel, der foregår som følge af kontakt formidlet gennem vibetrends.dk, sker udelukkende mellem dig og den pågældende konsulent/specialist.
          </p>
          <p>
            Vibetrends.dk og Kasper Landsvig (aiauto.dk) påtager sig intet ansvar for kvaliteten, leverancen, lovligheden eller eventuelle tab og skader opstået i forbindelse med ydelser leveret af konsulenter opført på denne platform.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-bold text-foreground">3. Indhold på platformen</h2>
          <p>
            Brugere er selv ansvarlige for det indhold, de indsender til Showcase, Forum eller andre steder på platformen. Det er strengt forbudt at indsende materiale, der krænker andres ophavsret, varemærker eller fortrolighedsaftaler.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-bold text-foreground">4. Ændring af vilkår</h2>
          <p>
            Vi forbeholder os retten til løbende at ændre eller opdatere disse brugervilkår uden forudgående varsel. Det er dit eget ansvar at holde dig opdateret med de gældende vilkår.
          </p>
        </section>
      </div>
    </div>
  );
}
