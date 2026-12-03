/** Coral UI: the small set of pieces local apps share. Pair with `@hraness/coral/ui/tokens.css`. */
import { useEffect, useRef, type CSSProperties, type InputHTMLAttributes, type ReactNode, type Ref } from "react";

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/** A stable hue for a name, so a site keeps its color everywhere. */
export function hue(text: string): number {
  let h = 7;
  for (const ch of text) h = (h * 31 + ch.codePointAt(0)!) % 360;
  return h;
}

/** A letter on a colored tile. Used instead of favicons, which would make a network request per site. */
export function Avatar({ text, letter, size = 28, title }: { text: string; letter?: string; size?: number; title?: string }) {
  const shown = (letter ?? text.replace(/^www\./, "")).trim().charAt(0).toUpperCase() || "?";
  const style = { "--hue": hue(text), "--size": `${size}px` } as CSSProperties;
  return (
    <span className="c-avatar" style={style} title={title} aria-hidden={title ? undefined : true}>
      {shown}
    </span>
  );
}

export function Chip({ children, tone, active, onClick, title }: { children: ReactNode; tone?: string; active?: boolean; onClick?: () => void; title?: string }) {
  const className = cx("c-chip", tone && `c-chip--${tone}`, active && "is-active");
  if (onClick)
    return (
      <button type="button" className={className} onClick={onClick} title={title} aria-pressed={active}>
        {children}
      </button>
    );
  return (
    <span className={className} title={title}>
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="c-kbd">{children}</kbd>;
}

export function SearchField({ ref, ...props }: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return (
    <label className="c-search">
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.6" stroke="currentColor" strokeWidth="1.6" />
        <path d="M10.6 10.6 14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <input ref={ref} type="search" spellCheck={false} autoComplete="off" autoCorrect="off" {...props} />
    </label>
  );
}

export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== new Date(now).getFullYear() && { year: "numeric" }) });
}

/**
 * Single-key shortcuts that stay out of the way while someone types: they fire only when focus
 * is not in a text field, except Escape.
 */
export function useKeys(handlers: Record<string, (event: KeyboardEvent) => void>): void {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if ((event.key === "Enter" || event.key === " ") && target?.closest("summary, button, a[href]")) return;
      const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
      if (typing && event.key !== "Escape") return;
      const handler = ref.current[event.key];
      if (handler) {
        event.preventDefault();
        handler(event);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export { ProjectBadge } from "./ProjectBadge.tsx";
