import type { TranscriptRole } from "@/contracts/voice";

/**
 * Local, browser-only memory log. The backend owns durable memory; this is the
 * frontend's own view of the conversation so the Memory screen is useful today.
 */
export interface MemoryEntry {
  id: string;
  ts: number;
  role: TranscriptRole;
  text: string;
  pinned: boolean;
}

export type MemoryFilter = "all" | "pinned" | "user" | "model";

export const MEMORY_LIMIT = 500;

export const addEntry = (list: MemoryEntry[], entry: MemoryEntry): MemoryEntry[] => {
  const next = [...list, entry];
  if (next.length <= MEMORY_LIMIT) return next;
  // Drop oldest unpinned first; pinned entries survive trimming.
  let excess = next.length - MEMORY_LIMIT;
  return next.filter((e) => (excess > 0 && !e.pinned ? (excess--, false) : true));
};

export const togglePin = (list: MemoryEntry[], id: string): MemoryEntry[] =>
  list.map((e) => (e.id === id ? { ...e, pinned: !e.pinned } : e));

export const removeEntry = (list: MemoryEntry[], id: string): MemoryEntry[] => list.filter((e) => e.id !== id);

export function queryEntries(list: MemoryEntry[], search: string, filter: MemoryFilter): MemoryEntry[] {
  const q = search.trim().toLowerCase();
  return list
    .filter((e) => (filter === "all" ? true : filter === "pinned" ? e.pinned : e.role === filter))
    .filter((e) => !q || e.text.toLowerCase().includes(q));
}

export function sanitizeEntries(raw: unknown): MemoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r: unknown) => {
    const e = r as Partial<MemoryEntry> | null;
    if (!e || typeof e.id !== "string" || typeof e.text !== "string" || typeof e.ts !== "number") return [];
    if (e.role !== "user" && e.role !== "model") return [];
    return [{ id: e.id, ts: e.ts, role: e.role, text: e.text, pinned: e.pinned === true }];
  });
}
