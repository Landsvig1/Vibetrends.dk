"use client";

import { useEffect, useRef, useState } from "react";
import { Copy, CheckCircle, Terminal, Cpu } from "lucide-react";
import { track } from "@vercel/analytics";
import { HOSTS, type FeedTypeSlug } from "@/lib/feedTypes";
import { buildConnectRecipe, type ConnectItem } from "@/lib/connect";
import { slugify } from "@/lib/slug";
import { recordAnalyticsEvent } from "@/lib/analyticsEvents";

function resolveConnectMeta(
  item: ConnectItem,
  feedType: FeedTypeSlug,
  hostSlug?: string,
) {
  const itemType = feedType === "skills" ? "skill" : feedType === "mcp-servers" ? "mcp" : "cli";
  const itemSlug = item.slug || slugify(item.name);
  const resolvedHost = hostSlug ?? (feedType === "skills" || feedType === "mcp-servers" ? "universal" : HOSTS[0].slug);
  return { itemType, itemSlug, resolvedHost };
}

export function trackConnectView(
  item: ConnectItem,
  feedType: FeedTypeSlug,
  hostSlug?: string,
) {
  const { itemType, itemSlug, resolvedHost } = resolveConnectMeta(item, feedType, hostSlug);

  try {
    track("connect_view", {
      item_slug: itemSlug,
      item_type: itemType,
      host_slug: resolvedHost,
    });
  } catch {
    // Analytics failure should never break rendering
  }

  recordAnalyticsEvent("connect_view", {
    itemType,
    itemSlug,
    hostSlug: resolvedHost,
  });
}

export function trackConnectCopy(
  item: ConnectItem,
  feedType: FeedTypeSlug,
  snippet: "install" | "command" | "config",
  hostSlug?: string,
) {
  const { itemType, itemSlug, resolvedHost } = resolveConnectMeta(item, feedType, hostSlug);

  try {
    track("copy_install", {
      item_slug: itemSlug,
      item_type: itemType,
      host_slug: resolvedHost,
      snippet,
    });
  } catch {
    // Analytics failure should never break copy interaction
  }

  // Mirrored to Supabase because Vercel custom events are not readable on this
  // project's plan; this is the copy that the analytics report actually reads.
  recordAnalyticsEvent("copy_install", {
    itemType,
    itemSlug,
    hostSlug: resolvedHost,
    snippet,
  });
}

// One-step install/connect component (R5/R6).
// For skills, presents a direct, distilled "INSTALLATION: Code" block that works across
// all AI agents without requiring host tab selection by default.
export default function ConnectBlock({
  feedType,
  item,
  lang = "da",
}: {
  feedType: FeedTypeSlug;
  item: ConnectItem;
  lang?: "da" | "en";
}) {
  const [host, setHost] = useState<string>(HOSTS[0].slug);
  const [copied, setCopied] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewedKeyRef = useRef<string | null>(null);

  const itemSlug = item.slug || slugify(item.name);

  useEffect(() => {
    const viewKey = `${feedType}:${itemSlug}`;
    if (viewedKeyRef.current === viewKey) return;

    const recordOnce = () => {
      if (viewedKeyRef.current === viewKey) return;
      viewedKeyRef.current = viewKey;
      trackConnectView(item, feedType);
    };

    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      recordOnce();
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          recordOnce();
          observer.disconnect();
        }
      },
      { threshold: 0.2 },
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [feedType, item, itemSlug]);

  const recipe = buildConnectRecipe(feedType, item, host, lang);

  const copy = (text: string, snippet: "install" | "command" | "config", hostSlug: string = host) => {
    navigator.clipboard.writeText(text);
    setCopied(snippet);
    setTimeout(() => setCopied(null), 2000);
    trackConnectCopy(item, feedType, snippet, hostSlug);
  };

  // Pure, simple INSTALLATION block for skills: no terminal icon, no agent badges, just easy install (/distill)
  if (feedType === "skills") {
    const cloneUrl = (item.githubUrl && /^https:\/\/github\.com\//i.test(item.githubUrl) ? item.githubUrl : undefined)
      ?? (item.source && /^https:\/\/github\.com\//i.test(item.source) ? item.source : undefined);
    const installCmd = item.installCommand?.trim() || (cloneUrl ? `git clone ${cloneUrl}` : null);

    return (
      <div
        ref={containerRef}
        data-testid="connect-block"
        className="p-6 rounded-2xl glass-panel border border-card-border space-y-4 shadow-xl relative"
      >
        <h4 className="text-xs font-bold text-foreground uppercase tracking-widest font-mono">
          {lang === "da" ? "Installation" : "Installation"}
        </h4>

        {installCmd ? (
          <div className="relative group">
            <div className="flex items-center justify-between rounded-xl bg-background border border-card-border p-3.5 font-mono text-xs text-accent-primary shadow-inner">
              <span className="break-all pr-3 font-bold selection:bg-accent-light">{installCmd}</span>
              <button
                type="button"
                onClick={() => copy(installCmd, "install", "universal")}
                aria-label={copied === "install" ? (lang === "da" ? "Kommando kopieret" : "Command copied") : (lang === "da" ? "Kopiér installationskommando" : "Copy install command")}
                className="p-2 rounded-lg bg-background border border-card-border text-text-secondary hover:text-foreground hover:bg-accent-light transition-all active:scale-90 cursor-pointer shrink-0"
              >
                {copied === "install" ? (
                  <CheckCircle className="h-4 w-4 text-accent-primary" aria-hidden="true" />
                ) : (
                  <Copy className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
            {copied === "install" && (
              <div
                role="status"
                aria-live="polite"
                className="absolute -top-3 right-3 text-[10px] font-mono font-bold bg-accent-primary text-white px-2 py-0.5 rounded-full shadow-md"
              >
                {lang === "da" ? "Kopieret!" : "Copied!"}
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-text-secondary leading-relaxed">
            {lang === "da"
              ? "Ingen direkte installationskommando. Åbn kildekoden for instruktioner."
              : "No direct install command. Open source code for instructions."}
          </p>
        )}
      </div>
    );
  }

  // Pure, universal CONFIGURATION block for MCP servers: no host tabs, works in any MCP client
  if (feedType === "mcp-servers") {
    const defaultRecipe = buildConnectRecipe("mcp-servers", item, "cursor", lang);
    const claudeRecipe = buildConnectRecipe("mcp-servers", item, "claude-code", lang);
    const configSnippet = defaultRecipe.configSnippet;
    const command = claudeRecipe.command;

    return (
      <div
        ref={containerRef}
        data-testid="connect-block"
        className="p-6 rounded-2xl glass-panel border border-card-border space-y-4 shadow-xl relative"
      >
        <div className="flex items-center gap-2">
          <Cpu className="h-4 w-4 text-accent-primary" aria-hidden="true" />
          <h4 className="text-xs font-bold text-foreground uppercase tracking-widest font-mono">
            {lang === "da" ? "MCP-konfiguration" : "MCP Configuration"}
          </h4>
        </div>

        {configSnippet ? (
          <div className="relative rounded-xl bg-background border border-card-border p-4 shadow-inner">
            <button
              type="button"
              onClick={() => copy(configSnippet, "config", "universal")}
              aria-label={lang === "da" ? "Kopiér konfiguration" : "Copy configuration"}
              className="absolute top-3 right-3 p-2 rounded-lg bg-background border border-card-border text-text-secondary hover:text-foreground hover:bg-accent-light transition active:scale-95 cursor-pointer"
            >
              {copied === "config" ? (
                <CheckCircle className="h-4 w-4 text-accent-primary" aria-hidden="true" />
              ) : (
                <Copy className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
            <pre className="overflow-x-auto font-mono text-xs text-accent-primary pr-10 whitespace-pre">
              {configSnippet}
            </pre>
            {copied === "config" && (
              <div
                role="status"
                aria-live="polite"
                className="absolute -top-3 right-3 text-[10px] font-mono font-bold bg-accent-primary text-white px-2 py-0.5 rounded-full shadow-md"
              >
                {lang === "da" ? "Kopieret!" : "Copied!"}
              </div>
            )}
          </div>
        ) : null}

        {command && (
          <div className="space-y-1.5">
            <span className="text-[10px] font-bold text-text-secondary uppercase tracking-widest font-mono">
              {lang === "da" ? "Eller via CLI" : "Or via CLI"}
            </span>
            <div className="flex items-center justify-between rounded-xl bg-background border border-card-border p-3.5 font-mono text-xs text-accent-primary shadow-inner">
              <span className="break-all pr-3 font-bold">{command}</span>
              <button
                type="button"
                onClick={() => copy(command, "command", "universal")}
                aria-label={lang === "da" ? "Kopiér kommando" : "Copy command"}
                className="p-2 rounded-lg bg-background border border-card-border text-text-secondary hover:text-foreground hover:bg-accent-light transition active:scale-95 cursor-pointer shrink-0"
              >
                {copied === "command" ? (
                  <CheckCircle className="h-4 w-4 text-accent-primary" aria-hidden="true" />
                ) : (
                  <Copy className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        )}

        <p className="text-xs text-text-secondary leading-relaxed">
          {lang === "da"
            ? "Tilføj posten under mcpServers i din MCP-klient."
            : "Add this entry under mcpServers in your MCP client."}
        </p>
      </div>
    );
  }

  const heading = lang === "da" ? "Forbind til en host" : "Connect to a host";
  const stepsLabel = lang === "da" ? "Trin" : "Steps";

  return (
    <div
      ref={containerRef}
      data-testid="connect-block"
      className="p-6 rounded-2xl glass-panel border border-card-border space-y-5 shadow-xl"
    >
      <div className="flex items-center gap-2">
        <Terminal className="h-4 w-4 text-accent-primary" aria-hidden="true" />
        <h4 className="text-xs font-bold text-foreground uppercase tracking-widest font-mono">
          {heading}
        </h4>
      </div>

      {/* Host picker */}
      <div className="flex flex-wrap gap-2">
        {HOSTS.map((h) => (
          <button
            key={h.slug}
            type="button"
            data-testid={`connect-host-${h.slug}`}
            onClick={() => setHost(h.slug)}
            aria-pressed={host === h.slug}
            className={`px-3 py-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
              host === h.slug
                ? "bg-accent-primary text-white font-extrabold shadow-md"
                : "bg-background border border-card-border text-text-secondary hover:bg-accent-light hover:text-foreground"
            }`}
          >
            {h.name}
          </button>
        ))}
      </div>

      {/* Copyable command */}
      {recipe.command && (
        <div className="flex items-center justify-between rounded-xl bg-background border border-card-border p-4 font-mono text-xs text-accent-primary shadow-inner">
          <span className="break-all pr-4 font-bold">{recipe.command}</span>
          <button
            type="button"
            onClick={() => copy(recipe.command!, "command", host)}
            aria-label={lang === "da" ? "Kopiér kommando" : "Copy command"}
            className="p-2 rounded-lg bg-background border border-card-border text-text-secondary hover:text-foreground hover:bg-accent-light transition active:scale-95 cursor-pointer shrink-0"
          >
            {copied === "command" ? (
              <CheckCircle className="h-4 w-4 text-accent-primary" aria-hidden="true" />
            ) : (
              <Copy className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>
      )}

      {/* Copyable config snippet */}
      {recipe.configSnippet && (
        <div className="relative rounded-xl bg-background border border-card-border p-4 shadow-inner">
          <button
            type="button"
            onClick={() => copy(recipe.configSnippet!, "config", host)}
            aria-label={lang === "da" ? "Kopiér konfiguration" : "Copy config"}
            className="absolute top-3 right-3 p-2 rounded-lg bg-background border border-card-border text-text-secondary hover:text-foreground hover:bg-accent-light transition active:scale-95 cursor-pointer"
          >
            {copied === "config" ? (
              <CheckCircle className="h-4 w-4 text-accent-primary" aria-hidden="true" />
            ) : (
              <Copy className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
          <pre className="overflow-x-auto font-mono text-xs text-accent-primary pr-10 whitespace-pre">
            {recipe.configSnippet}
          </pre>
        </div>
      )}

      {/* Steps */}
      <div className="space-y-1">
        <span className="text-[10px] font-bold text-text-secondary uppercase tracking-widest">
          {stepsLabel}
        </span>
        <ol className="list-decimal list-inside space-y-1 text-sm text-text-secondary break-words">
          {recipe.steps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      </div>
    </div>
  );
}
