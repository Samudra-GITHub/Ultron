"use client";

import { AnimatePresence, motion } from "framer-motion";
import { useMemo, useState } from "react";
import { queryEntries, type MemoryFilter } from "@/state/memory";
import { useUltron } from "@/state/ultron-provider";
import { copyText, downloadJson } from "@/services/browser-io";
import { Icon } from "../icons";
import { ScreenShell } from "../ui";

const day = (ts: number) =>
  new Date(ts).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function MemoryScreen() {
  const { memory, pinMemory, deleteMemory, clearMemory, reducedMotion, pushToast } = useUltron();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<MemoryFilter>("all");
  const [confirmClear, setConfirmClear] = useState(false);

  const entries = useMemo(() => queryEntries(memory, search, filter).slice().reverse(), [memory, search, filter]);
  const groups = useMemo(() => {
    const out: { label: string; items: typeof entries }[] = [];
    for (const e of entries) {
      const label = day(e.ts);
      const last = out.at(-1);
      if (last?.label === label) last.items.push(e);
      else out.push({ label, items: [e] });
    }
    return out;
  }, [entries]);
  const pinned = memory.filter((e) => e.pinned).length;

  return (
    <ScreenShell
      eyebrow="Memory"
      title="Intelligence archive"
      lead="A local log of this browser's conversations. Pin what matters, delete what doesn't. Durable long-term memory is handled by the backend."
      actions={
        <div className="flex gap-2">
          <button
            type="button"
            className="chip-btn"
            disabled={!memory.length}
            onClick={() => {
              downloadJson("ultron-memory.json", memory);
              pushToast("notice", "Memory exported.");
            }}
          >
            <Icon name="download" className="size-4" /> Export
          </button>
          {confirmClear ? (
            <button
              type="button"
              className="chip-btn chip-btn-danger"
              onClick={() => {
                clearMemory();
                setConfirmClear(false);
              }}
              onBlur={() => setConfirmClear(false)}
              autoFocus
            >
              Confirm: erase {memory.length}
            </button>
          ) : (
            <button type="button" className="chip-btn" disabled={!memory.length} onClick={() => setConfirmClear(true)}>
              <Icon name="trash" className="size-4" /> Clear all
            </button>
          )}
        </div>
      }
    >
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <div className="relative min-w-56 flex-1">
          <Icon name="search" className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-mute" />
          <label htmlFor="memory-search" className="sr-only">
            Search memory
          </label>
          <input
            id="memory-search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search memory"
            className="field w-full pl-10"
          />
        </div>
        <div role="radiogroup" aria-label="Filter" className="segmented">
          {(
            [
              ["all", `All ${memory.length}`],
              ["pinned", `Pinned ${pinned}`],
              ["user", "Commands"],
              ["model", "Responses"],
            ] as [MemoryFilter, string][]
          ).map(([v, label]) => (
            <button key={v} type="button" role="radio" aria-checked={filter === v} data-on={filter === v} onClick={() => setFilter(v)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {!entries.length ? (
        <div className="empty">
          <div className="empty-mark" aria-hidden />
          <p className="panel-title">{memory.length ? "No matches" : "Nothing remembered yet"}</p>
          <p className="mt-1 max-w-sm text-sm text-mute">
            {memory.length ? "Try a different search or filter." : "Every message you exchange with ULTRON is logged here, on this device only."}
          </p>
        </div>
      ) : (
        <div className="space-y-8">
          {groups.map((g) => (
            <section key={g.label} aria-label={g.label}>
              <h2 className="eyebrow mb-3">{g.label}</h2>
              <ol className="ledger">
                <AnimatePresence initial={false}>
                  {g.items.map((e) => (
                    <motion.li
                      key={e.id}
                      layout={!reducedMotion}
                      initial={reducedMotion ? false : { opacity: 0, x: -10 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, height: 0, marginBottom: 0 }}
                      transition={{ duration: 0.25 }}
                      className="ledger-row"
                      data-role={e.role}
                      data-pinned={e.pinned}
                    >
                      <time className="ledger-time" dateTime={new Date(e.ts).toISOString()}>
                        {clock(e.ts)}
                      </time>
                      <div className="min-w-0 flex-1">
                        <div className="ledger-who">{e.role === "user" ? "Command" : "ULTRON response"}{e.pinned ? " · retained" : ""}</div>
                        <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-ink">{e.text}</p>
                      </div>
                      <div className="ledger-actions">
                        <button
                          type="button"
                          className="icon-btn"
                          aria-pressed={e.pinned}
                          aria-label={e.pinned ? "Unpin" : "Pin"}
                          title={e.pinned ? "Unpin" : "Pin"}
                          onClick={() => pinMemory(e.id)}
                        >
                          <Icon name="pin" className="size-4" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label="Copy"
                          title="Copy"
                          onClick={async () => pushToast("notice", (await copyText(e.text)) ? "Copied." : "Copy failed.")}
                        >
                          <Icon name="copy" className="size-4" />
                        </button>
                        <button type="button" className="icon-btn" aria-label="Delete" title="Delete" onClick={() => deleteMemory(e.id)}>
                          <Icon name="trash" className="size-4" />
                        </button>
                      </div>
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ol>
            </section>
          ))}
        </div>
      )}
    </ScreenShell>
  );
}
