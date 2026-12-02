"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import type { TtsProvider } from "@/contracts/voice";
import { VERIFIED_ON_REAL_HARDWARE } from "@/contracts/verification";
import { INPUT_LANGUAGES } from "@/state/settings";
import { useUltron } from "@/state/ultron-provider";
import { Icon } from "../icons";
import { Panel, ScreenShell, SelectField, Segmented, Slider, StatusChip, Toggle } from "../ui";
import { Waveform } from "../waveform";

const subscribeVoices = (cb: () => void) => {
  if (typeof speechSynthesis === "undefined") return () => undefined;
  speechSynthesis.addEventListener("voiceschanged", cb);
  return () => speechSynthesis.removeEventListener("voiceschanged", cb);
};
// getVoices() returns a fresh array each call; cache by length+first URI so useSyncExternalStore stays stable.
let cache: SpeechSynthesisVoice[] = [];
const getVoices = () => {
  if (typeof speechSynthesis === "undefined") return cache;
  const v = speechSynthesis.getVoices();
  if (v.length !== cache.length || v[0]?.voiceURI !== cache[0]?.voiceURI) cache = v;
  return cache;
};
const noVoices: SpeechSynthesisVoice[] = [];

const SAMPLE = "Systems nominal. I am ULTRON, and I am listening.";

export function VoiceScreen() {
  const { engine, voice, settings, updateVoice, health, reducedMotion, setWakeWord, pushToast } = useUltron();
  const v = settings.voice;
  const caps = voice.capabilities;
  const voices = useSyncExternalStore(subscribeVoices, getVoices, () => noVoices);
  const [testing, setTesting] = useState(false);
  const [micTest, setMicTest] = useState(false);
  const [sample, setSample] = useState(SAMPLE);

  // Stop test audio and release the mic when leaving the screen.
  useEffect(
    () => () => {
      engine.stopPreview();
      engine.stopMicTest();
    },
    [engine],
  );

  const ALL_PROVIDERS: { value: TtsProvider; label: string }[] = [
    { value: "browser", label: "System voice" },
    { value: "elevenlabs", label: "ElevenLabs" },
    { value: "engine", label: "Engine native" },
  ];
  const providers = ALL_PROVIDERS.filter((p) => caps.providers.includes(p.value));

  const elevenReady = typeof health === "object" && health.elevenlabs;

  const playTest = async () => {
    if (testing) {
      engine.stopPreview();
      setTesting(false);
      return;
    }
    setTesting(true);
    try {
      await engine.preview(sample.trim() || SAMPLE);
    } catch (e) {
      pushToast("error", e instanceof Error ? e.message : "Could not play the test phrase.");
    } finally {
      setTesting(false);
    }
  };

  const toggleMic = async () => {
    if (micTest) {
      engine.stopMicTest();
      setMicTest(false);
      return;
    }
    const ok = await engine.testMic();
    setMicTest(ok);
    if (!ok) pushToast("error", "Microphone unavailable. Check browser permission and that a mic is connected.");
  };

  const permTone = voice.mic.permission === "granted" ? "ok" : voice.mic.permission === "denied" ? "bad" : "off";

  return (
    <ScreenShell
      eyebrow="Voice Studio"
      title="Tune how ULTRON hears and speaks"
      lead="Test your microphone, pick a voice, and set the wake word. Everything here applies to the next utterance."
    >
      <div className="grid gap-5 lg:grid-cols-2">
        <Panel eyebrow="Input" title="Microphone" actions={<StatusChip tone={permTone}>{voice.mic.permission}</StatusChip>}>
          <div className="my-3 rounded-xl border border-line bg-well p-3">
            <Waveform engine={engine} state={voice.state} source="input" reducedMotion={reducedMotion} height={64} />
          </div>
          <button type="button" className="chip-btn" onClick={() => void toggleMic()} aria-pressed={micTest} disabled={voice.sessionActive}>
            <Icon name={micTest ? "stop" : "mic"} className="size-4" />
            {micTest ? "Stop mic test" : "Test microphone"}
          </button>
          {voice.sessionActive && <p className="mt-2 text-[13px] text-mute">A session is using the mic. End it to run a test.</p>}
          <SelectField
            label="Recognition language"
            value={v.inputLanguage}
            onChange={(inputLanguage) => updateVoice({ inputLanguage })}
            options={INPUT_LANGUAGES.map((l) => ({ value: l.tag, label: l.label }))}
            hint="English (India) handles Hinglish best in Chrome and Edge. Takes effect on the next listening turn."
          />
          {!caps.speechInput && voice.ready && (
            <p className="text-[13px] text-ultron">This browser has no speech recognition. Use Chrome or Edge for voice input.</p>
          )}
        </Panel>

        <Panel eyebrow="Output" title="Voice">
          <Toggle
            label="Speak replies aloud"
            description="Off keeps ULTRON silent; replies still appear in the transcript."
            checked={v.voiceOutput}
            onChange={(voiceOutput) => updateVoice({ voiceOutput })}
          />
          <Segmented label="Provider" value={v.provider} onChange={(provider) => updateVoice({ provider })} options={providers} />

          {v.provider === "browser" && (
            <SelectField
              label="System voice"
              value={v.browserVoiceURI ?? ""}
              onChange={(id) => updateVoice({ browserVoiceURI: id || null })}
              options={[
                { value: "", label: voices.length ? "Browser default" : "No system voices found" },
                ...voices.map((s) => ({ value: s.voiceURI, label: `${s.name} (${s.lang})` })),
              ]}
              hint="Hindi and Indian-English voices read Hinglish more naturally."
            />
          )}
          {v.provider === "elevenlabs" && (
            <div className="py-3 text-[13px] leading-snug text-mute">
              <StatusChip tone={elevenReady ? "ok" : "warn"}>{elevenReady ? "Configured" : "Not configured"}</StatusChip>
              <p className="mt-2">
                The ElevenLabs voice is chosen on the server with <code className="code">ELEVENLABS_VOICE_ID</code>. If it is
                unavailable, ULTRON falls back to the system voice and tells you.
              </p>
            </div>
          )}
          {v.provider === "engine" && (
            <SelectField
              label="Engine voice"
              value={v.engineVoice ?? ""}
              onChange={(id) => updateVoice({ engineVoice: id || null })}
              options={[{ value: "", label: "Engine default" }, ...caps.engineVoices.map((n) => ({ value: n, label: n }))]}
            />
          )}

          <Slider label="Volume" value={v.volume} min={0} max={1} step={0.05} onChange={(volume) => updateVoice({ volume })} format={(x) => `${Math.round(x * 100)}%`} />
          <Slider
            label="Speed"
            value={v.rate}
            min={0.5}
            max={1.6}
            step={0.05}
            onChange={(rate) => updateVoice({ rate })}
            format={(x) => `${x.toFixed(2)}×`}
            hint={v.provider === "browser" ? undefined : "Speed and pitch apply to system voices."}
          />
          <Slider label="Pitch" value={v.pitch} min={0.5} max={1.5} step={0.05} onChange={(pitch) => updateVoice({ pitch })} format={(x) => x.toFixed(2)} />
        </Panel>

        <Panel eyebrow="Preview" title="Hear it" className="lg:col-span-2">
          <div className="grid gap-4 md:grid-cols-[1fr_auto] md:items-end">
            <div>
              <label htmlFor="voice-sample" className="mb-2 block text-sm font-medium text-ink">
                Test phrase
              </label>
              <textarea id="voice-sample" rows={2} value={sample} maxLength={400} onChange={(e) => setSample(e.target.value)} className="field w-full resize-none" />
            </div>
            <button type="button" className="chip-btn chip-btn-primary h-11" onClick={() => void playTest()} aria-pressed={testing}>
              <Icon name={testing ? "stop" : "play"} className="size-4" />
              {testing ? "Stop" : "Play"}
            </button>
          </div>
          <div className="mt-4 rounded-xl border border-line bg-well p-3">
            <Waveform engine={engine} state="SPEAKING" source="output" reducedMotion={reducedMotion} height={56} />
          </div>
          {v.provider === "browser" && (
            <p className="mt-2 text-[13px] text-mute">System voices expose no audio stream, so this meter follows word timing rather than the exact waveform.</p>
          )}
        </Panel>

        <Panel
          eyebrow="Activation"
          title="Wake word: “Hey ULTRON”"
          className="lg:col-span-2"
          actions={<StatusChip tone={voice.wakeWord.status === "listening" ? "signal" : caps.wakeWord ? "ok" : "off"}>{voice.wakeWord.status}{caps.wakeWord && !VERIFIED_ON_REAL_HARDWARE.wakeWord ? " · unverified" : ""}</StatusChip>}
        >
          {!caps.wakeWord && (
            <p className="my-2 rounded-lg border border-line bg-well px-3 py-2.5 text-[13px] leading-snug text-mute">
              {voice.wakeWord.reason ?? "Wake-word detection is unavailable."} These controls are saved now and handed to the engine
              when it connects. Nothing is detected or simulated until then.
            </p>
          )}
          <div className="grid gap-x-8 md:grid-cols-3">
            <Toggle
              label="Wake-word mode"
              description="Listen on-device for the phrase while idle."
              checked={voice.wakeWord.status === "listening"}
              disabled={!caps.wakeWord}
              onChange={(on) => void setWakeWord(on)}
            />
            <Slider
              label="Sensitivity"
              value={v.wakeWord.sensitivity}
              min={0}
              max={1}
              step={0.05}
              onChange={(sensitivity) => updateVoice({ wakeWord: { sensitivity } })}
              format={(x) => (x < 0.34 ? "Strict" : x > 0.66 ? "Sensitive" : "Balanced")}
              hint="Higher catches more, but may false-trigger."
            />
            <Slider
              label="Cooldown"
              value={v.wakeWord.cooldownMs}
              min={500}
              max={10000}
              step={250}
              onChange={(cooldownMs) => updateVoice({ wakeWord: { cooldownMs } })}
              format={(x) => `${(x / 1000).toFixed(1)}s`}
              hint="Ignore repeat triggers for this long."
            />
          </div>
        </Panel>
      </div>
    </ScreenShell>
  );
}
