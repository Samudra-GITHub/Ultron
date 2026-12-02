import { AppShell } from "@/components/app-shell";
import { parseEngineKind } from "@/services/voice/create-engine";

// Gemini Live is the default. `/?engine=browser` is the only way to get the turn-based fallback.
export default async function Home({ searchParams }: { searchParams: Promise<{ engine?: string | string[] }> }) {
  const { engine } = await searchParams;
  return <AppShell engineKind={parseEngineKind(Array.isArray(engine) ? engine[0] : engine)} />;
}
