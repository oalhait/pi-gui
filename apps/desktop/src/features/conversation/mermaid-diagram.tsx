import { useEffect, useId, useState } from "react";
import type { Mermaid } from "mermaid";
import { useActiveTheme, type ActiveTheme } from "../../ui/active-theme";

/*
 * Renders a ```mermaid fence as a diagram. Mermaid is large, so it loads on the
 * first diagram. While a message streams the source is often incomplete: the
 * last diagram that parsed stays on screen, and the source shows until one does.
 */

let mermaidModule: Promise<Mermaid> | null = null;

function loadMermaid(): Promise<Mermaid> {
  mermaidModule ??= import("mermaid").then((module) => module.default);
  return mermaidModule;
}

// Streaming grows the source on every tick; wait for it to settle.
const RENDER_DELAY_MS = 120;

function themeConfig(theme: ActiveTheme) {
  const token = (name: `--${string}`) => theme.tokens[name];
  const fontFamily = getComputedStyle(document.body).fontFamily || "sans-serif";
  return {
    startOnLoad: false,
    securityLevel: "strict" as const,
    theme: "base" as const,
    fontFamily,
    themeVariables: {
      darkMode: theme.variant === "dark",
      fontFamily,
      fontSize: "13px",
      background: token("--main"),
      primaryColor: token("--surface-muted"),
      primaryTextColor: token("--text"),
      primaryBorderColor: token("--line-strong"),
      secondaryColor: token("--surface"),
      tertiaryColor: token("--main"),
      lineColor: token("--muted"),
      textColor: token("--text"),
      clusterBkg: token("--surface"),
      clusterBorder: token("--line"),
      edgeLabelBackground: token("--main"),
      noteBkgColor: token("--surface-muted"),
      noteTextColor: token("--text"),
      noteBorderColor: token("--line-strong"),
    },
  };
}

export function MermaidDiagram({ source }: { readonly source: string }) {
  const theme = useActiveTheme();
  const reactId = useId();
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const renderDiagram = async () => {
      try {
        const mermaid = await loadMermaid();
        if (cancelled) return;
        mermaid.initialize(themeConfig(theme));
        if (!(await mermaid.parse(source, { suppressErrors: true }))) {
          if (!cancelled) setFailed(true);
          return;
        }
        const id = `mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}-${Date.now()}`;
        const result = await mermaid.render(id, source);
        if (!cancelled) {
          setSvg(result.svg);
          setFailed(false);
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    const timer = window.setTimeout(() => {
      // renderDiagram handles its own errors.
      renderDiagram().catch(() => undefined);
    }, RENDER_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [source, theme, reactId]);

  const sourceBlock = (
    <pre>
      <code className="language-mermaid">{source}</code>
    </pre>
  );

  if (!svg) {
    return (
      <div className="message__mermaid" data-state={failed ? "error" : "pending"}>
        {sourceBlock}
        {failed ? (
          <div className="message__mermaid-note">Couldn&apos;t render this Mermaid diagram.</div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="message__mermaid" data-state="rendered" data-testid="mermaid-diagram">
      <div className="message__mermaid-toolbar">
        <button type="button" onClick={() => setShowSource((value) => !value)}>
          {showSource ? "Diagram" : "Source"}
        </button>
      </div>
      {showSource ? (
        sourceBlock
      ) : (
        // Mermaid's "strict" security level sanitizes the SVG with DOMPurify.
        <div className="message__mermaid-svg" dangerouslySetInnerHTML={{ __html: svg }} />
      )}
    </div>
  );
}
