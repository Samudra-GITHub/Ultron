export interface MemoryTurn {
  role: "user" | "model";
  text: string;
  at: number;
}

/** Persistence seam. Phase 3 supplies a durable implementation; Phase 2 keeps turns in memory only. */
export interface MemoryStore {
  load(): MemoryTurn[];
  save(turns: MemoryTurn[]): void;
}

export class InMemoryStore implements MemoryStore {
  private turns: MemoryTurn[] = [];
  load = () => this.turns;
  save = (turns: MemoryTurn[]) => {
    this.turns = turns;
  };
}

/** Finalized transcript of the conversation. Shared by voice sessions and typed turns. */
export class ConversationMemoryService {
  private turns: MemoryTurn[];

  constructor(
    private readonly store: MemoryStore = new InMemoryStore(),
    private readonly max = 200,
  ) {
    this.turns = [...store.load()];
  }

  add(role: MemoryTurn["role"], text: string, at = Date.now()): void {
    const clean = text.trim();
    if (!clean) return;
    this.turns.push({ role, text: clean, at });
    if (this.turns.length > this.max) this.turns.splice(0, this.turns.length - this.max);
    this.store.save(this.turns);
  }

  all(): readonly MemoryTurn[] {
    return this.turns;
  }

  /** Recent turns shaped for `POST /api/chat` (must start with a user turn). */
  history(limit = 40): { role: "user" | "model"; text: string }[] {
    const h = this.turns.slice(-limit).map(({ role, text }) => ({ role, text }));
    while (h[0]?.role === "model") h.shift();
    return h;
  }

  /** Plain-text recap used to re-seed a brand new Live session after a failed resume. */
  seedText(maxChars = 2000): string | null {
    const lines: string[] = [];
    let used = 0;
    for (let i = this.turns.length - 1; i >= 0; i--) {
      const t = this.turns[i] as MemoryTurn;
      const line = `${t.role === "user" ? "User" : "ULTRON"}: ${t.text}`;
      if (used + line.length > maxChars) break;
      lines.unshift(line);
      used += line.length;
    }
    return lines.length
      ? `Earlier in this conversation (context only, do not reply to this message):\n${lines.join("\n")}`
      : null;
  }

  clear(): void {
    this.turns = [];
    this.store.save(this.turns);
  }
}
