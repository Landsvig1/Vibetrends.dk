import { ImageResponse } from "next/og";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isAllowedImageUrl } from "./allowedImageHosts";
import { plainTextDescription } from "./seo";

export const ogSize = { width: 1200, height: 630 };
export const ogContentType = "image/png";

// Paper, Forest Ink and the type the site actually uses. The old card was
// purple-on-cream in a system sans, which matched nothing on the site.
//
// Sans only, per DESIGN.md: Plus Jakarta Sans does the work, extrabold and
// tight at display sizes. Instrument Serif is reserved for quoted human text,
// which a card like this never carries.
const PAPER = "#FAF9F6";
const INK = "#1E1E1E";
const MUTED = "#4F4F4C";
const FOREST = "#264021";
const BORDER = "#E6E3DC";
const WASH = "#F0F4EF";

const PANEL_WIDTH = 330;
const TEXT_WIDTH = ogSize.width - PANEL_WIDTH - 64 - 48;
const SUBTITLE_MAX = 110;
const SHOT_PANEL_WIDTH = 700;
const SHOT_TEXT_WIDTH = ogSize.width - SHOT_PANEL_WIDTH - 56 - 32;
const SHOT_SUBTITLE_MAX = 75;
const SHOT_TITLE_MAX_HEIGHT = 200;
// A feed shows the card at roughly a third of its size, and LinkedIn's compact
// layout smaller still, so nothing here is set below 30px.
const TITLE_SIZES = [120, 104, 88, 76, 64, 54, 46];
const TITLE_MAX_HEIGHT = 270;

const IMAGE_TIMEOUT_MS = 4000;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

// Read once per lambda instance, not once per card. process.cwd() is the
// project root in both `next dev` and the traced serverless bundle; the .ttf
// files are pulled into that bundle by outputFileTracingIncludes, since a
// cwd-relative read is invisible to the build tracer.
//
// These are the static 400 and 800 instances. The variable Plus Jakarta Sans
// that Google ships by default cannot be used here: satori fails to parse it
// and the route 500s with "Cannot read properties of undefined".
let fontsPromise: Promise<{ regular: Buffer; extraBold: Buffer }> | null = null;

function loadFonts() {
  fontsPromise ??= (async () => {
    const dir = join(process.cwd(), "assets", "fonts");
    const [regular, extraBold] = await Promise.all([
      readFile(join(dir, "PlusJakartaSans-Regular.ttf")),
      readFile(join(dir, "PlusJakartaSans-ExtraBold.ttf")),
    ]);
    return { regular, extraBold };
  })();
  return fontsPromise;
}

/** Cut at a word boundary and mark the cut, so a card never ends mid-word. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[\s.,:;(-]+$/, "")}…`;
}

/** Approximate width of Plus Jakarta Sans 800 at -0.025em, in ems. */
function textWidthEm(text: string): number {
  let width = 0;
  for (const char of text) {
    if (/[\sfijlrtI.,:;'’!()|-]/.test(char)) width += 0.35;
    else if (/[\p{Lu}mwæ]/u.test(char)) width += 0.8;
    else width += 0.6;
  }
  return width;
}

/** Largest title size that keeps every word whole and the title within maxHeight. */
export function titleFontSize(title: string, width = TEXT_WIDTH, maxHeight = TITLE_MAX_HEIGHT): number {
  const words = title.split(/\s+/);
  const fits = TITLE_SIZES.find((size) => {
    const lineEm = width / size;
    let lines = 1;
    let used = 0;
    for (const word of words) {
      const wordEm = textWidthEm(word);
      if (wordEm > lineEm) return false;
      const next = used ? used + 0.35 + wordEm : wordEm;
      if (next > lineEm) {
        lines += 1;
        used = wordEm;
      } else {
        used = next;
      }
    }
    return lines * size * 1.05 <= maxHeight;
  });
  return fits ?? TITLE_SIZES[TITLE_SIZES.length - 1];
}

/**
 * Fetch a screenshot as a data URI, or null when it cannot be used. Satori
 * throws on an image it cannot load, which would leave the page with no card at
 * all, so every failure here falls back to the text card. Limited to the hosts
 * next/image allows, and to the two formats the renderer decodes reliably.
 */
export async function loadScreenshot(url: string | undefined): Promise<string | null> {
  if (!url || !isAllowedImageUrl(url)) return null;
  try {
    const res = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    if (!res.ok || Number(res.headers.get("content-length") ?? 0) > IMAGE_MAX_BYTES) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > IMAGE_MAX_BYTES) return null;
    const mime =
      bytes.subarray(0, 4).toString("hex") === "89504e47"
        ? "image/png"
        : bytes.subarray(0, 3).toString("hex") === "ffd8ff"
          ? "image/jpeg"
          : null;
    return mime ? `data:${mime};base64,${bytes.toString("base64")}` : null;
  } catch {
    return null;
  }
}

/** The site's koala (KoalaIcon), with literal colors since satori has no CSS variables. */
function Koala({ size, color, ground }: { size: number; color: string; ground: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 100 100">
      <circle cx="25" cy="35" r="20" fill={color} />
      <circle cx="25" cy="35" r="10" fill={ground} />
      <circle cx="75" cy="35" r="20" fill={color} />
      <circle cx="75" cy="35" r="10" fill={ground} />
      <ellipse cx="50" cy="55" rx="40" ry="35" fill={color} />
      <circle cx="35" cy="48" r="4.5" fill={ground} />
      <circle cx="65" cy="48" r="4.5" fill={ground} />
      <rect x="42" y="55" width="16" height="22" rx="8" fill={ground} />
    </svg>
  );
}

function TextCard({ label, title, subtitle }: { label?: string; title: string; subtitle?: string }) {
  return (
    <div style={{ display: "flex", width: "100%", height: "100%", background: PAPER }}>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          width: ogSize.width - PANEL_WIDTH,
          padding: "56px 48px 56px 64px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 24 }}>
          <div style={{ display: "flex", fontSize: 38, fontWeight: 800, color: FOREST }}>vibetrends.dk</div>
          {label ? (
            <div
              style={{
                display: "flex",
                fontSize: 30,
                color: FOREST,
                background: WASH,
                border: `1px solid ${BORDER}`,
                borderRadius: 6,
                padding: "4px 16px",
              }}
            >
              {label}
            </div>
          ) : null}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          <div
            style={{
              display: "flex",
              fontSize: titleFontSize(title),
              fontWeight: 800,
              letterSpacing: "-0.025em",
              lineHeight: 1.05,
              textWrap: "balance",
              color: INK,
            }}
          >
            {title}
          </div>
          {subtitle ? (
            <div style={{ display: "flex", fontSize: 36, color: MUTED, lineHeight: 1.35 }}>{subtitle}</div>
          ) : null}
        </div>
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: PANEL_WIDTH,
          background: FOREST,
        }}
      >
        <Koala size={250} color={PAPER} ground={FOREST} />
      </div>
    </div>
  );
}

/** Same split as TextCard, with the screenshot on the forest panel in place of the koala. */
function ScreenshotCard({ title, subtitle, screenshot }: { title: string; subtitle?: string; screenshot: string }) {
  return (
    <div style={{ display: "flex", width: "100%", height: "100%", background: PAPER }}>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          width: ogSize.width - SHOT_PANEL_WIDTH,
          padding: "56px 32px 56px 56px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <Koala size={52} color={FOREST} ground={PAPER} />
          <div style={{ display: "flex", fontSize: 34, fontWeight: 800, color: FOREST }}>vibetrends.dk</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          <div
            style={{
              display: "flex",
              fontSize: titleFontSize(title, SHOT_TEXT_WIDTH, SHOT_TITLE_MAX_HEIGHT),
              fontWeight: 800,
              letterSpacing: "-0.025em",
              lineHeight: 1.05,
              textWrap: "balance",
              color: INK,
            }}
          >
            {title}
          </div>
          {subtitle ? (
            <div style={{ display: "flex", fontSize: 32, color: MUTED, lineHeight: 1.35 }}>{subtitle}</div>
          ) : null}
        </div>
      </div>
      {/* 16:9 like the stored screenshots, running off the right edge so the
          page's headline, usually top left, stays readable in a feed. */}
      <div
        style={{
          display: "flex",
          position: "relative",
          width: SHOT_PANEL_WIDTH,
          height: ogSize.height,
          background: FOREST,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            position: "absolute",
            left: 48,
            top: 94,
            width: 784,
            height: 441,
            borderRadius: 16,
            overflow: "hidden",
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- satori renders plain img only */}
          <img src={screenshot} alt="" width={784} height={441} style={{ objectFit: "cover", objectPosition: "top" }} />
        </div>
      </div>
    </div>
  );
}

/**
 * Render a branded 1200x630 OpenGraph card. With a usable `imageUrl` the
 * screenshot sits beside the text; otherwise the koala does.
 */
export async function renderOgImage({
  label,
  title,
  subtitle,
  imageUrl,
}: {
  label?: string;
  title: string;
  subtitle?: string;
  imageUrl?: string;
}) {
  const [{ regular, extraBold }, screenshot] = await Promise.all([loadFonts(), loadScreenshot(imageUrl)]);
  const heading = clipText(title, 70);
  const plain = subtitle ? plainTextDescription(subtitle) : undefined;

  return new ImageResponse(
    screenshot ? (
      <ScreenshotCard
        title={heading}
        subtitle={plain && clipText(plain, SHOT_SUBTITLE_MAX)}
        screenshot={screenshot}
      />
    ) : (
      <TextCard label={label} title={heading} subtitle={plain && clipText(plain, SUBTITLE_MAX)} />
    ),
    {
      ...ogSize,
      fonts: [
        { name: "Plus Jakarta Sans", data: regular, style: "normal", weight: 400 },
        { name: "Plus Jakarta Sans", data: extraBold, style: "normal", weight: 800 },
      ],
    }
  );
}
