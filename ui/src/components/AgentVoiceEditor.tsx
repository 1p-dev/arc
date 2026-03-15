import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, Play, RefreshCw, Save, Search, Square } from "lucide-react";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { useVoiceCredentials } from "@/hooks/useVoiceCredentials";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";

// ---------------------------------------------------------------------------
// Types (mirrors plugin/src/voice-config.ts AgentVoiceConfig)
// ---------------------------------------------------------------------------

interface AgentVoiceConfig {
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsVoiceName?: string;
  ttsInstructions?: string;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  updatedAt?: string;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function AgentVoiceEditor({ agentId }: { agentId: string }) {
  const gw = useGateway();
  const { api, credentials } = useVoiceCredentials();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [serverConfig, setServerConfig] = useState<AgentVoiceConfig>({});
  const [draftVoiceId, setDraftVoiceId] = useState<string>("");

  // ElevenLabs voice list
  const [voices, setVoices] = useState<VoiceProviderVoiceRecord[]>([]);
  const [voicesLoading, setVoicesLoading] = useState(false);

  // Search
  const [search, setSearch] = useState("");

  // Preview playback
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Auto-resolve first available ElevenLabs credential
  const elevenLabsCredential = useMemo(
    () => credentials.find((c) => c.provider === "elevenlabs" && (!c.kind || c.kind === "shared" || c.kind === "tts")),
    [credentials],
  );

  // Load per-agent voice config
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    gw.request("voice.config.get", { agentId }).then((res) => {
      if (cancelled) return;
      if (res.ok && res.payload) {
        const cfg = (res.payload as { config: AgentVoiceConfig }).config ?? {};
        setServerConfig(cfg);
        setDraftVoiceId(cfg.ttsVoiceId ?? "");
      }
      setLoading(false);
    }).catch(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [agentId, gw]);

  // Load ElevenLabs voices
  const refreshVoices = useCallback(async () => {
    if (!elevenLabsCredential) return;
    setVoicesLoading(true);
    try {
      const result = await api.listProviderVoices({
        provider: "elevenlabs",
        credentialId: elevenLabsCredential.credentialId,
      });
      setVoices(result);
    } catch {
      setVoices([]);
    } finally {
      setVoicesLoading(false);
    }
  }, [api, elevenLabsCredential]);

  useEffect(() => {
    void refreshVoices();
  }, [refreshVoices]);

  // Preview
  const handlePreview = useCallback((voice: VoiceProviderVoiceRecord) => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (playingVoiceId === voice.voiceId) {
      setPlayingVoiceId(null);
      return;
    }
    if (!voice.previewUrl) return;
    const audio = new Audio(voice.previewUrl);
    audio.onended = () => setPlayingVoiceId(null);
    audio.onerror = () => setPlayingVoiceId(null);
    audioRef.current = audio;
    setPlayingVoiceId(voice.voiceId);
    void audio.play();
  }, [playingVoiceId]);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  const isDirty = draftVoiceId !== (serverConfig.ttsVoiceId ?? "");
  const serverVoice = voices.find((v) => v.voiceId === serverConfig.ttsVoiceId);

  // Filter voices by search
  const filteredVoices = useMemo(() => {
    if (!search.trim()) return voices;
    const q = search.toLowerCase();
    return voices.filter((v) =>
      v.name.toLowerCase().includes(q) ||
      (v.category?.toLowerCase().includes(q)),
    );
  }, [voices, search]);

  // Group by category
  const grouped = useMemo(() => {
    const map = new Map<string, VoiceProviderVoiceRecord[]>();
    for (const v of filteredVoices) {
      const cat = v.category ?? "other";
      const list = map.get(cat) ?? [];
      list.push(v);
      map.set(cat, list);
    }
    return map;
  }, [filteredVoices]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const voiceName = voices.find((v) => v.voiceId === draftVoiceId)?.name;
      const patch: Partial<AgentVoiceConfig> = {
        ttsVoiceId: draftVoiceId || undefined,
        ttsVoiceName: voiceName || undefined,
      };
      const res = await gw.request("voice.config.set", { agentId, config: patch });
      if (!res.ok) throw new Error((res.error as { message?: string })?.message ?? "Failed to save");
      const updated = (res.payload as { config: AgentVoiceConfig }).config ?? {};
      setServerConfig(updated);
      setDraftVoiceId(updated.ttsVoiceId ?? "");
      toast.success(`Voice updated${voiceName ? ` to ${voiceName}` : ""}`);
    } catch (err) {
      toast.error(`Failed to save voice: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  }, [agentId, gw, draftVoiceId, voices]);

  if (loading) {
    return (
      <div className="bg-card border border-border rounded-xl p-6">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading voice config...
        </div>
      </div>
    );
  }

  return (
    <div className="bg-card border border-border rounded-xl p-6 space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-foreground mb-0.5">Voice</h2>
          <p className="text-xs text-muted-foreground">
            {serverVoice
              ? <>Currently using <span className="font-medium text-foreground">{serverVoice.name}</span>{serverVoice.category ? ` (${serverVoice.category})` : ""}</>
              : serverConfig.ttsVoiceName
                ? <>Currently using <span className="font-medium text-foreground">{serverConfig.ttsVoiceName}</span></>
                : serverConfig.ttsVoiceId
                  ? <>Voice ID: <span className="font-mono text-foreground">{serverConfig.ttsVoiceId}</span></>
                  : "No voice configured. Using provider default."}
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isDirty && (
            <Button
              onClick={() => void handleSave()}
              disabled={saving}
              size="sm"
            >
              {saving ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Save className="mr-1.5 h-3.5 w-3.5" />}
              Save
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void refreshVoices()}
            disabled={voicesLoading}
            title="Refresh voices"
          >
            {voicesLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          </Button>
        </div>
      </div>

      {!elevenLabsCredential ? (
        <div className="rounded-lg border border-border/70 bg-muted/30 p-3 text-sm text-muted-foreground">
          No ElevenLabs credential found. Add one in Settings &gt; Voice to pick a voice.
        </div>
      ) : voices.length === 0 ? (
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted-foreground">
            {voicesLoading ? "Loading voices..." : "No voices loaded."}
          </span>
          {!voicesLoading && (
            <Button variant="outline" size="sm" onClick={() => void refreshVoices()}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Load voices
            </Button>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {/* Search */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground/50" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={`Search ${voices.length} voices...`}
              className="pl-9 h-9"
            />
          </div>

          {/* Voice list */}
          <div className="border border-border rounded-lg max-h-[360px] overflow-y-auto">
            {filteredVoices.length === 0 ? (
              <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                No voices matching "{search}"
              </div>
            ) : (
              [...grouped.entries()].map(([category, categoryVoices]) => (
                <div key={category}>
                  <div className="sticky top-0 bg-muted/80 backdrop-blur-sm px-3 py-1.5 text-[11px] font-medium text-muted-foreground uppercase tracking-wider border-b border-border">
                    {category}
                  </div>
                  {categoryVoices.map((voice) => {
                    const isSelected = draftVoiceId === voice.voiceId;
                    const isCurrent = serverConfig.ttsVoiceId === voice.voiceId;
                    const isPlaying = playingVoiceId === voice.voiceId;

                    return (
                      <div
                        key={voice.voiceId}
                        className={`flex items-center gap-2 px-3 py-2 cursor-pointer transition-colors border-b border-border last:border-b-0 ${
                          isSelected
                            ? "bg-primary/5"
                            : "hover:bg-muted/50"
                        }`}
                        onClick={() => setDraftVoiceId(voice.voiceId)}
                      >
                        <div className={`shrink-0 w-4 h-4 rounded-full border flex items-center justify-center ${
                          isSelected
                            ? "border-primary bg-primary"
                            : "border-border"
                        }`}>
                          {isSelected && <Check className="w-2.5 h-2.5 text-primary-foreground" />}
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-foreground truncate">
                              {voice.name}
                            </span>
                            {isCurrent && !isSelected && (
                              <span className="text-[10px] text-muted-foreground">current</span>
                            )}
                          </div>
                        </div>

                        {voice.previewUrl && (
                          <button
                            onClick={(e) => { e.stopPropagation(); handlePreview(voice); }}
                            className={`shrink-0 p-1.5 rounded-md transition-colors ${
                              isPlaying
                                ? "text-destructive hover:bg-destructive/10"
                                : "text-muted-foreground hover:text-foreground hover:bg-muted"
                            }`}
                            title={isPlaying ? "Stop" : "Preview"}
                          >
                            {isPlaying
                              ? <Square className="w-3.5 h-3.5" />
                              : <Play className="w-3.5 h-3.5" />}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          <div className="text-[11px] text-muted-foreground">
            {filteredVoices.length} of {voices.length} voices
            {search && ` matching "${search}"`}
          </div>
        </div>
      )}
    </div>
  );
}
