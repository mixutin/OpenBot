import { Children, createContext, isValidElement, memo, useContext, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Icon } from "./Icon";

export interface MentionInfo {
  /** handle -> "me" | "user" | "agent" */
  handles: Record<string, "me" | "user" | "agent">;
}

const MentionContext = createContext<MentionInfo>({ handles: {} });
export const MentionProvider = MentionContext.Provider;

const MENTION_RE = /(^|[^\w@])@([a-z0-9][a-z0-9._-]{0,31})/gi;

function withMentions(children: ReactNode, handles: MentionInfo["handles"]): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child !== "string") return child;
    const out: ReactNode[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    MENTION_RE.lastIndex = 0;
    while ((m = MENTION_RE.exec(child))) {
      const handle = m[2]!.toLowerCase().replace(/[._-]+$/, "");
      const kind = handles[handle];
      if (!kind) continue;
      const start = m.index + m[1]!.length;
      out.push(child.slice(last, start));
      out.push(
        <span key={start} className={`mention mention-${kind}`}>
          @{handle}
        </span>,
      );
      last = start + 1 + handle.length;
    }
    if (last === 0) return child;
    out.push(child.slice(last));
    return out;
  });
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard unavailable */
    }
  };
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{lang || "text"}</span>
        <button type="button" className="code-copy" onClick={copy} aria-label={copied ? "Copied" : "Copy code"}>
          <Icon name={copied ? "check" : "copy"} size={16} />
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

function useComponents(): Components {
  const { handles } = useContext(MentionContext);
  return useMemo(() => buildComponents(handles), [handles]);
}

function buildComponents(handles: MentionInfo["handles"]): Components {
  const wrap = (Tag: string) =>
    function Wrapped({ children, node: _node, ...rest }: { children?: ReactNode; node?: unknown } & React.HTMLAttributes<HTMLElement>) {
      const El = Tag as React.ElementType;
      return <El {...rest}>{withMentions(children, handles)}</El>;
    };
  return {
    a: ({ children, href, node: _node, ...rest }) => (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ),
    pre: ({ children }) => {
      const child = Children.toArray(children)[0];
      if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
        const lang = /language-([\w+#-]+)/.exec(child.props.className ?? "")?.[1] ?? "";
        return <CodeBlock lang={lang} code={textOf(child.props.children).replace(/\n$/, "")} />;
      }
      return <pre>{children}</pre>;
    },
    code: ({ children, className, node: _node, ...rest }) => (
      <code className={className} {...rest}>
        {children}
      </code>
    ),
    table: ({ children, node: _node, ...rest }) => (
      <div className="md-table">
        <table {...rest}>{children}</table>
      </div>
    ),
    p: wrap("p"),
    li: wrap("li"),
    td: wrap("td"),
    th: wrap("th"),
    strong: wrap("strong"),
    em: wrap("em"),
    h1: wrap("h3"),
    h2: wrap("h3"),
    h3: wrap("h4"),
    h4: wrap("h4"),
    img: ({ alt, src }) => (
      <a href={typeof src === "string" ? src : undefined} target="_blank" rel="noopener noreferrer">
        {alt || "Image"}
      </a>
    ),
  };
}

/** Renders message markdown: GitHub-flavored, no raw HTML, links open in a new tab. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const components = useComponents();
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  );
});
