import Link from "next/link";
import { ArrowLeft, Heart, Cpu, Terminal, User, Sparkles, Globe, ShieldCheck } from "lucide-react";
import { Suspense } from "react";
import { Agent, getRelatedAgents } from "@/lib/db";
import AgentActionSection from "./AgentActionSection";
import ConnectBlock from "./ConnectBlock";
import { jsonLdScript } from "@/lib/jsonLd";
import { deriveVibeInsights } from "@/lib/vibeInsights";

// Single-ink ramp: insights are distinguished by descending emphasis, not by hue
// (see DESIGN.md, The Single Ink Rule).
const INSIGHT_DOT_COLORS = [
  "bg-accent-primary",
  "bg-accent-primary/75",
  "bg-accent-primary/55",
  "bg-accent-primary/40",
  "bg-accent-primary/25",
];

// Up to 3 other approved CLI/MCP entries sharing a tag. Renders nothing when
// there are none. Exported for unit testing.
export async function RelatedTools({ agent }: { agent: Agent }) {
  const related = await getRelatedAgents(agent.id, agent.tags, "da");
  if (related.length === 0) return null;

  return (
    <section className="space-y-4" aria-labelledby="related-tools-heading">
      <h3 id="related-tools-heading" className="text-lg font-bold text-foreground">
        Relaterede tools
      </h3>
      <ul className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {related.map(r => (
          <li key={r.id}>
            <Link
              href={`${r.category === "MCP Server" ? "/mcp" : "/cli"}/${r.slug}`}
              className="block h-full p-4 rounded-xl glass-card border border-card-border hover:border-accent-primary/40 transition-colors space-y-1"
            >
              <span className="text-[10px] font-bold text-accent-primary uppercase tracking-widest">{r.category}</span>
              <span className="block text-sm font-bold text-foreground">{r.name}</span>
              <span className="block text-xs text-text-secondary line-clamp-2">{r.description}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

// Shared detail view for an Agent or an MCP server (same `agents` table shape).
// `backHref` controls where the back link returns (/cli or /mcp).
export default function AgentDetailView({
  agent,
  backHref,
}: {
  agent: Agent;
  backHref: string;
}) {
  const categoryIcons = {
    "CLI": <Terminal className="h-5 w-5" />,
    "MCP Server": <Cpu className="h-5 w-5" />,
    "Host": <Globe className="h-5 w-5" />,
  };

  // MCP servers and CLIs are both backed by the agents table; map the row
  // category to its feed type so the connect recipe is host-appropriate.
  const feedType = agent.category === "MCP Server" ? "mcp-servers" : "cli";
  const insights = deriveVibeInsights(agent, "da");

  return (
    <div className="space-y-10">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: jsonLdScript({
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            "name": agent.name,
            "description": agent.description,
            "applicationCategory": "DeveloperApplication",
            ...(agent.sourceUrl ? { "url": agent.sourceUrl } : {}),
            "author": {
              "@type": "Person",
              "name": agent.developer
            }
          })
        }}
      />
      <Link
        href={backHref}
        className="flex items-center text-text-secondary hover:text-foreground text-sm font-semibold transition-colors"
      >
        <ArrowLeft className="h-4 w-4 mr-2" />
        Tilbage til Registry
      </Link>

      {/* Source order is the phone order: header, install and actions, then the
          prompt and related tools. From lg the sidebar spans both rows of the right
          column. The 1fr second row absorbs a sidebar taller than the header, so no
          gap opens under it. */}
      <div className="grid grid-cols-1 lg:grid-cols-3 lg:grid-rows-[auto_1fr] gap-x-10 gap-y-8">
        {/* Left, top: Agent Info */}
        <div className="lg:col-span-2 min-w-0">
          <div className="p-8 rounded-2xl glass-panel border border-card-border space-y-6 shadow-2xl relative overflow-hidden">
            <div className="absolute top-0 right-0 p-8 opacity-5">
               <Cpu className="h-32 w-32" />
            </div>

            <div className="flex justify-between items-start gap-4 relative z-10">
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                   <div className="p-2.5 rounded-xl bg-accent-light border border-accent-primary/20 text-accent-primary">
                     {categoryIcons[agent.category as keyof typeof categoryIcons] || <Cpu className="h-5 w-5" />}
                   </div>
                   <span className="text-xs font-bold text-accent-primary uppercase tracking-widest">{agent.category}</span>
                </div>
                <h1 className="text-3xl sm:text-4xl font-extrabold text-foreground leading-tight">
                  {agent.name}
                </h1>
              </div>
              <div className="flex items-center space-x-2 px-3 py-1.5 rounded-lg bg-accent-light border border-accent-primary/20 text-accent-primary">
                <Heart className="h-4 w-4 fill-current" />
                <span className="font-mono font-bold">{agent.upvotes}</span>
              </div>
            </div>

            <p className="text-text-secondary text-lg leading-relaxed relative z-10">
              {agent.description}
            </p>

            <div className="flex flex-wrap gap-2 relative z-10">
               {agent.tags.map(tag => (
                 <Link
                   key={tag}
                   href={`${backHref}?q=${encodeURIComponent(tag)}`}
                   className="px-3 py-1 rounded-full bg-background border border-card-border text-text-secondary text-xs font-mono hover:text-accent-primary hover:border-accent-primary/40 transition-colors"
                 >
                   #{tag}
                 </Link>
               ))}
            </div>

            <div className="flex items-center space-x-4 pt-6 border-t border-card-border text-xs text-text-secondary relative z-10">
               <div className="flex items-center space-x-2">
                 <User className="h-4 w-4" />
                 <span>Udgivet af <span className="text-text-secondary font-bold">@{agent.developer}</span></span>
               </div>
               <span className="text-text-secondary">&middot;</span>
               <div className="flex items-center space-x-2">
                 <ShieldCheck className="h-4 w-4 text-accent-primary" />
                 <span className="text-accent-primary/80">
                   Verificeret Vibe Tool
                 </span>
               </div>
               {agent.sourceUrl && (
                 <>
                   <span className="text-text-secondary">&middot;</span>
                   <a
                     href={agent.sourceUrl}
                     target="_blank"
                     rel="noopener noreferrer"
                     className="flex items-center space-x-1.5 text-text-secondary hover:text-accent-primary transition-colors"
                   >
                     <Globe className="h-4 w-4" />
                     <span className="font-bold underline-offset-2 hover:underline">
                       Kilde
                     </span>
                   </a>
                 </>
               )}
            </div>
          </div>
        </div>

        {/* Right: Actions & Stats. min-w-0 because a grid item defaults to
            min-width:auto, so ConnectBlock's <pre> config snippet would widen
            the track instead of scrolling inside itself. */}
        <div className="min-w-0 space-y-6 lg:col-start-3 lg:row-start-1 lg:row-span-2">
           <ConnectBlock
             feedType={feedType}
             item={{ slug: agent.slug, name: agent.name, installCommand: agent.installCommand, source: agent.sourceUrl }}
           />
           <AgentActionSection agent={agent} backHref={backHref} />

           <div className="p-6 rounded-2xl glass-card border border-card-border space-y-4">
              <h4 className="text-sm font-bold text-foreground uppercase tracking-wider flex items-center">
                <Sparkles className="h-4 w-4 mr-2 text-accent-primary" />
                Vibe Insights
              </h4>
              {insights.length > 0 ? (
                <ul className="space-y-3 text-xs text-text-secondary leading-relaxed">
                   {insights.map((insight, i) => (
                     <li key={insight.id} className="flex gap-2">
                        <div className={`h-1.5 w-1.5 rounded-full mt-1.5 flex-shrink-0 ${INSIGHT_DOT_COLORS[i % INSIGHT_DOT_COLORS.length]}`} />
                        <span>{insight.text}</span>
                     </li>
                   ))}
                </ul>
              ) : (
                <p className="text-xs text-text-secondary italic">
                  Ingen automatiske indsigter endnu.
                </p>
              )}
           </div>
        </div>

        {/* Left, below: System Prompt & Related */}
        <div className="lg:col-span-2 min-w-0 space-y-8">
          {/* System Prompt / Instructions Section */}
          {agent.systemPrompt && agent.systemPrompt.trim().length > 0 && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                 <h3 className="text-lg font-bold text-foreground flex items-center">
                   <Terminal className="h-5 w-5 mr-2 text-accent-primary" />
                   {agent.category === "MCP Server" ? "Instruktioner & Kontekst" : "System Prompt"}
                 </h3>
                 <span className="text-[10px] text-text-secondary font-mono uppercase tracking-widest bg-background px-2 py-1 rounded border border-card-border">
                   Raw Output
                 </span>
              </div>
              <div className="relative group">
                 <div className="relative p-6 rounded-2xl bg-background border border-card-border font-mono text-sm text-text-secondary leading-relaxed whitespace-pre-wrap overflow-x-auto shadow-inner">
                    {agent.systemPrompt}
                 </div>
              </div>
            </div>
          )}

          <Suspense fallback={null}>
            <RelatedTools agent={agent} />
          </Suspense>
        </div>
      </div>
    </div>
  );
}
