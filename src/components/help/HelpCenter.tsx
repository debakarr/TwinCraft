import { useEffect, useMemo, useRef, useState } from "react";
import { commandRegistry, formatChordForDisplay, resolveCommandKeybindings, tc } from "@/lib/commands";
import {
  getTopic,
  listTopics,
  parseBlocks,
  parseInline,
  searchTopics,
  type HelpTopic,
} from "@/lib/help";
import { useT } from "@/lib/i18n";
import { detectCommandPlatform, getEffectiveKeybindingOverrides } from "@/stores/commandStore";
import { useHelpStore } from "@/stores/helpStore";
import { DialogFrame } from "./DialogFrame";

function Inline({ text }: { text: string }) {
  return (
    <>
      {parseInline(text).map((s, i) =>
        s.kind === "bold" ? (
          <strong key={i}>{s.text}</strong>
        ) : s.kind === "code" ? (
          <code key={i} className="rounded bg-tc-bg px-1 font-mono text-[0.9em]">
            {s.text}
          </code>
        ) : (
          <span key={i}>{s.text}</span>
        )
      )}
    </>
  );
}

function TopicBody({ topic, onOpenTopic }: { topic: HelpTopic; onOpenTopic: (id: string) => void }) {
  const tr = useT();
  const blocks = useMemo(() => parseBlocks(topic.body), [topic.body]);
  const related = topic.related.map((id) => listTopics().find((t) => t.id === id)).filter(Boolean) as HelpTopic[];
  const platform = detectCommandPlatform();
  const overrides = getEffectiveKeybindingOverrides();
  const commands = topic.commands
    .map((id) => commandRegistry.list().find((d) => d.id === id))
    .filter((d): d is NonNullable<typeof d> => Boolean(d));

  return (
    <article data-testid="help-topic" data-topic-id={topic.id} className="space-y-3 text-sm leading-relaxed">
      {blocks.map((b, i) => {
        if (b.kind === "heading") {
          const Tag = (b.level === 1 ? "h3" : "h4") as "h3" | "h4";
          return (
            <Tag key={i} className={b.level === 1 ? "text-base font-semibold" : "pt-1 font-semibold"}>
              {b.text}
            </Tag>
          );
        }
        if (b.kind === "list") {
          const List = b.ordered ? "ol" : "ul";
          return (
            <List key={i} className={`space-y-1 ps-5 ${b.ordered ? "list-decimal" : "list-disc"}`}>
              {b.items.map((item, j) => (
                <li key={j}>
                  <Inline text={item} />
                </li>
              ))}
            </List>
          );
        }
        return (
          <p key={i}>
            <Inline text={b.text} />
          </p>
        );
      })}
      {commands.length > 0 && (
        <section>
          <h4 className="pt-1 font-semibold">{tr("help.center.relatedCommands")}</h4>
          <ul className="space-y-0.5">
            {commands.map((d) => {
              const chords = resolveCommandKeybindings(d, overrides, platform).map((c) =>
                formatChordForDisplay(c, platform)
              );
              return (
                <li key={d.id}>
                  {tc(d.titleKey, d.id)}
                  {chords.length > 0 && (
                    <kbd className="ms-2 rounded border border-tc-border px-1 font-mono text-xs">{chords.join(" / ")}</kbd>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {related.length > 0 && (
        <section>
          <h4 className="pt-1 font-semibold">{tr("help.center.relatedTopics")}</h4>
          <ul className="flex flex-wrap gap-2">
            {related.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => onOpenTopic(t.id)}
                  className="rounded border border-tc-border px-2 py-0.5 text-xs text-tc-blue hover:border-tc-blue"
                >
                  {t.title}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}

/** Searchable in-app Help Center; opens on the topic for the current view (#34). */
export function HelpCenter() {
  const open = useHelpStore((s) => s.helpOpen);
  if (!open) return null;
  return <HelpCenterDialog />;
}

function HelpCenterDialog() {
  const tr = useT();
  const close = useHelpStore((s) => s.closeHelp);
  const initialId = useHelpStore((s) => s.helpTopicId);
  const [query, setQuery] = useState("");
  const [topicId, setTopicId] = useState(() => getTopic(initialId).id);
  const [cursor, setCursor] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const results = useMemo(() => searchTopics(query), [query]);
  const topic = getTopic(topicId);

  const select = (id: string) => {
    setTopicId(id);
    setQuery("");
    setCursor(0);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((c) => Math.max(0, Math.min(results.length - 1, c + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter" && results[cursor]) {
      e.preventDefault();
      setTopicId(results[cursor].topic.id);
    }
  };

  return (
    <DialogFrame titleId="help-center-title" title={tr("help.center.title")} testId="help-center" onClose={close} wide>
      <div className="grid min-h-0 flex-1 gap-0 md:grid-cols-[16rem_1fr]">
        <div className="flex min-h-0 flex-col border-b border-tc-border md:border-b-0 md:border-e" onKeyDown={onKeyDown}>
          <div className="p-3">
            <input
              ref={searchRef}
              type="search"
              data-testid="help-search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setCursor(0);
              }}
              placeholder={tr("help.center.searchPlaceholder")}
              aria-label={tr("help.center.searchPlaceholder")}
              aria-controls="help-topic-list"
              className="w-full rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs"
            />
          </div>
          <ul id="help-topic-list" aria-label={tr("help.center.topics")} className="min-h-0 flex-1 overflow-auto px-2 pb-2">
            {results.length === 0 && (
              <li role="presentation" className="px-2 py-3 text-xs text-tc-text-muted" data-testid="help-no-results">
                {tr("help.center.noResults")}
              </li>
            )}
            {results.map((r, i) => (
              <li key={r.topic.id}>
                <button
                  type="button"
                  data-testid={`help-result-${r.topic.id}`}
                  aria-current={(query !== "" ? i === cursor : r.topic.id === topicId) ? "true" : undefined}
                  onClick={() => select(r.topic.id)}
                  className={`w-full rounded px-2 py-1.5 text-start text-xs hover:bg-tc-blue/10 ${
                    (query !== "" ? i === cursor : r.topic.id === topicId) ? "bg-tc-blue/10" : ""
                  }`}
                >
                  <span className="block font-medium">{r.topic.title}</span>
                  {query !== "" && <span className="block truncate text-tc-text-muted">{r.snippet}</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="min-h-0 overflow-auto p-5" tabIndex={0} role="region" aria-label={topic.title}>
          <TopicBody topic={topic} onOpenTopic={select} />
        </div>
      </div>
    </DialogFrame>
  );
}
