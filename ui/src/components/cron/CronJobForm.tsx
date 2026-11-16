import { useCallback, useEffect, useRef, useMemo, useState } from "react";
import {
  Sunrise, HeartPulse, BellRing, Moon, CalendarDays, ChevronDown, X, Plus, Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetFooter,
} from "@/components/ui/sheet";
import { Separator } from "@/components/ui/separator";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { useConnectedModels } from "@/monitors/hooks";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { useChatDeliveryTitle } from "./useChatDeliveryTitle";
import type {
  CronFormState, CronFieldErrors, CronPreset, CronJob, CronWakeMode, CronDeliveryMode, CronWeekday,
  CronFormTimesRule,
} from "./cron-utils";
import {
  CRON_TIMES_MAX,
  CRON_TIMES_RULES_MAX,
  CRON_WEEKDAYS,
  DEFAULT_FORM,
  formatWeekday,
  suggestNextTime,
  PRESETS,
  announceHasNoChannel,
  chatDeliveryTarget,
  validateForm,
  hasErrors,
  formToCreatePayload,
  formToUpdatePatch,
  jobToFormState,
  cloneJobToFormState,
} from "./cron-utils";

const PRESET_ICONS: Record<string, typeof Sunrise> = {
  sunrise: Sunrise,
  heartPulse: HeartPulse,
  bellRing: BellRing,
  moon: Moon,
  calendarDays: CalendarDays,
};

type Props = {
  open: boolean;
  onClose: () => void;
  onSubmit: (payload: Record<string, unknown>) => Promise<void>;
  editingJob?: CronJob | null;
  /** A saved job to copy: the form opens on it as a new job, and saving creates one. */
  cloneSource?: CronJob | null;
  agents: { id: string; name?: string }[];
  busy?: boolean;
  /** The runtime's timezone, where a cron job with none of its own runs (`cron.status`). */
  runtimeTimezone?: string;
  /** The tab an edit opens on: the job page's "Edit projects" opens Projects. */
  initialTab?: "details" | "projects";
};

function FieldError({ error }: { error?: string }) {
  if (!error) return null;
  return <p className="text-xs text-destructive mt-1">{error}</p>;
}

/**
 * Wrapper that forces pointer-events back on document.body while the
 * ModelPickerModal is open. Radix Dialog (Sheet) sets pointer-events:none
 * on body, which blocks the picker's portal. We override it here and
 * restore the original value on unmount.
 */
function ModelPickerPortal({ models, providers, currentModel, onSelect, onClear, onClose }: {
  models: Parameters<typeof ModelPickerModal>[0]["models"];
  providers: Parameters<typeof ModelPickerModal>[0]["connectedProviders"];
  currentModel?: string;
  onSelect: (id: string) => void;
  onClear?: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const prev = document.body.style.pointerEvents;
    document.body.style.pointerEvents = "auto";
    return () => { document.body.style.pointerEvents = prev; };
  }, []);
  return (
    <ModelPickerModal
      models={models}
      connectedProviders={providers}
      currentModel={currentModel}
      onSelect={onSelect}
      onClear={onClear}
      onClose={onClose}
    />
  );
}

/** Textarea that auto-expands to fit content (no scrollbar). */
function AutoTextarea({ value, onChange, placeholder, id, className }: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  id?: string;
  className?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const resize = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);
  useEffect(resize, [value, resize]);
  return (
    <textarea
      ref={ref}
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onInput={resize}
      placeholder={placeholder}
      rows={2}
      className={`flex w-full rounded-xl border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 resize-none overflow-hidden ${className ?? ""}`}
    />
  );
}

export default function CronJobForm({
  open,
  onClose,
  onSubmit,
  editingJob,
  cloneSource,
  agents,
  busy,
  runtimeTimezone,
  initialTab = "details",
}: Props) {
  const [form, setForm] = useState<CronFormState>({ ...DEFAULT_FORM });
  const [errors, setErrors] = useState<CronFieldErrors>({});
  const [showPresets, setShowPresets] = useState(true);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [activeTab, setActiveTab] = useState<"details" | "projects">("details");
  const { models, providers } = useConnectedModels();

  const isEdit = !!editingJob;

  // Reset form when opening
  useEffect(() => {
    if (open) {
      setActiveTab(editingJob ? initialTab : "details");
      if (editingJob) {
        setForm(jobToFormState(editingJob));
        setShowPresets(false);
      } else if (cloneSource) {
        setForm(cloneJobToFormState(cloneSource));
        setShowPresets(false);
      } else {
        setForm({ ...DEFAULT_FORM });
        setShowPresets(true);
      }
      setErrors({});
    }
  }, [open, editingJob, cloneSource, initialTab]);

  const patch = (p: Partial<CronFormState>) => setForm((f) => ({ ...f, ...p }));
  const patchRule = (index: number, change: Partial<CronFormTimesRule>) =>
    setForm((f) => ({
      ...f,
      timesRules: f.timesRules.map((rule, i) => (i === index ? { ...rule, ...change } : rule)),
    }));

  // Auto-switch payload kind based on session target. Only re-runs when
  // sessionTarget changes; payloadKind is a snap-to value we want to set
  // once on that transition, not re-check on every payloadKind edit.
  useEffect(() => {
    if (form.sessionTargetKind === "main" && form.payloadKind === "agentTurn") {
      patch({ payloadKind: "systemEvent" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.sessionTargetKind]);

  const applyPreset = (preset: CronPreset) => {
    const next = { ...DEFAULT_FORM, ...preset.form };
    setForm(next);
    setShowPresets(false);
    setErrors({});
  };

  const handleSubmit = async () => {
    const fieldErrors = validateForm(form);
    setErrors(fieldErrors);
    if (hasErrors(fieldErrors)) return;
    // An edit sends only what changed about the schedule (formToUpdatePatch).
    const payload = editingJob ? formToUpdatePatch(form, editingJob) : formToCreatePayload(form);
    await onSubmit(payload);
  };

  // Announce delivery needs an agent turn (which every non-main target runs).
  const canAnnounce = form.sessionTargetKind !== "main" && form.payloadKind === "agentTurn";
  // An announce with no channel is allowed: the runtime keeps the result in the job's run history, so the form says so.
  const keptInRunHistory = announceHasNoChannel(form);
  // "This chat": a job an agent made in a web chat can post its answers back
  // there. Only an isolated agent turn has an answer to post.
  const chatKey = chatDeliveryTarget(editingJob);
  const canPostToChat = !!chatKey && form.sessionTargetKind === "isolated" && form.payloadKind === "agentTurn";
  const chatTitle = useChatDeliveryTitle(chatKey);

  return (
    <>
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent
        className="sm:max-w-lg overflow-y-auto"
        onInteractOutside={(e) => { if (showModelPicker) e.preventDefault(); }}
        onPointerDownOutside={(e) => { if (showModelPicker) e.preventDefault(); }}
      >
        <SheetHeader>
          <SheetTitle>{isEdit ? "Edit scheduled job" : "New scheduled job"}</SheetTitle>
        </SheetHeader>

        {isEdit && (
          <div className="mt-4 flex gap-1 border-b border-border pb-2">
            <Button size="sm" variant={activeTab === "details" ? "secondary" : "ghost"} onClick={() => setActiveTab("details")}>Details</Button>
            <Button size="sm" variant={activeTab === "projects" ? "secondary" : "ghost"} onClick={() => setActiveTab("projects")}>Projects</Button>
          </div>
        )}

        {activeTab === "details" ? <div className="space-y-6 py-4">
          {/* Presets (only for new jobs) */}
          {!isEdit && showPresets && (
            <div className="space-y-3">
              <Label className="text-xs text-muted-foreground uppercase tracking-wider">Start from a template</Label>
              <div className="grid grid-cols-1 gap-2">
                {PRESETS.map((preset) => {
                  const Icon = PRESET_ICONS[preset.icon] ?? CalendarDays;
                  return (
                    <button
                      key={preset.id}
                      onClick={() => applyPreset(preset)}
                      className="flex items-start gap-3 p-3 rounded-lg border hover:bg-muted/50 transition-colors text-left"
                    >
                      <Icon className="w-5 h-5 mt-0.5 text-primary shrink-0" />
                      <div>
                        <div className="text-sm font-medium">{preset.label}</div>
                        <div className="text-xs text-muted-foreground">{preset.description}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
              <Button variant="ghost" size="sm" className="w-full" onClick={() => setShowPresets(false)}>
                Or start blank
              </Button>
            </div>
          )}

          {/* Main form */}
          {(!showPresets || isEdit) && (
            <>
              {/* Name */}
              <div className="space-y-2">
                <Label htmlFor="cron-name">Name</Label>
                <Input
                  id="cron-name"
                  value={form.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  placeholder="e.g. Morning briefing"
                />
                <FieldError error={errors.name} />
              </div>

              {/* Description */}
              <div className="space-y-2">
                <Label htmlFor="cron-desc">Description (optional)</Label>
                <Input
                  id="cron-desc"
                  value={form.description}
                  onChange={(e) => patch({ description: e.target.value })}
                  placeholder="What does this job do?"
                />
              </div>

              <Separator />

              {/* Schedule */}
              <div className="space-y-3">
                <Label className="text-xs text-muted-foreground uppercase tracking-wider">Schedule</Label>
                <Tabs value={form.scheduleKind} onValueChange={(v) => patch({ scheduleKind: v as CronFormState["scheduleKind"] })}>
                  <TabsList className="w-full">
                    <TabsTrigger value="times" className="flex-1">Times</TabsTrigger>
                    <TabsTrigger value="cron" className="flex-1">Cron</TabsTrigger>
                    <TabsTrigger value="every" className="flex-1">Interval</TabsTrigger>
                    <TabsTrigger value="at" className="flex-1">One-shot</TabsTrigger>
                  </TabsList>
                </Tabs>

                {form.scheduleKind === "times" && (
                  <div className="space-y-3">
                    {form.timesRules.map((rule, ruleIndex) => {
                      const ruleName = `Rule ${ruleIndex + 1}`;
                      return (
                        <div key={ruleIndex} role="group" aria-label={ruleName} className="space-y-2 rounded-lg border p-3">
                          <div className="flex items-center justify-between">
                            <Label className="text-xs text-muted-foreground">{ruleName}</Label>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={`Remove ${ruleName.toLowerCase()}`}
                              disabled={form.timesRules.length <= 1}
                              onClick={() => patch({ timesRules: form.timesRules.filter((_, i) => i !== ruleIndex) })}
                            >
                              <Trash2 className="w-4 h-4" />
                            </Button>
                          </div>
                          <ToggleGroup
                            type="multiple"
                            variant="outline"
                            size="sm"
                            className="flex-wrap justify-start"
                            aria-label={`${ruleName} days`}
                            value={rule.days}
                            onValueChange={(v) => patchRule(ruleIndex, { days: v as CronWeekday[] })}
                          >
                            {CRON_WEEKDAYS.map((day) => (
                              <ToggleGroupItem key={day} value={day} aria-label={formatWeekday(day)}>
                                {formatWeekday(day)}
                              </ToggleGroupItem>
                            ))}
                          </ToggleGroup>
                          <FieldError error={errors[`timesRules.${ruleIndex}.days`]} />
                          {rule.times.map((time, timeIndex) => (
                            <div key={timeIndex} className="flex items-center gap-2">
                              <Input
                                type="time"
                                value={time}
                                onChange={(e) =>
                                  patchRule(ruleIndex, {
                                    times: rule.times.map((t, i) => (i === timeIndex ? e.target.value : t)),
                                  })
                                }
                                aria-label={`Time ${timeIndex + 1}`}
                                className="w-[140px] text-sm"
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                aria-label={`Remove time ${timeIndex + 1}`}
                                disabled={rule.times.length <= 1}
                                onClick={() => patchRule(ruleIndex, { times: rule.times.filter((_, i) => i !== timeIndex) })}
                              >
                                <X className="w-4 h-4" />
                              </Button>
                            </div>
                          ))}
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={rule.times.length >= CRON_TIMES_MAX}
                            onClick={() => patchRule(ruleIndex, { times: [...rule.times, suggestNextTime(rule.times)] })}
                          >
                            <Plus className="w-4 h-4 mr-1" />
                            Add time
                          </Button>
                          <FieldError error={errors[`timesRules.${ruleIndex}.times`]} />
                        </div>
                      );
                    })}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={form.timesRules.length >= CRON_TIMES_RULES_MAX}
                      onClick={() => patch({ timesRules: [...form.timesRules, { days: [], times: ["09:00"] }] })}
                    >
                      <Plus className="w-4 h-4 mr-1" />
                      Add rule
                    </Button>
                    <FieldError error={errors.timesRules} />
                    <Input
                      value={form.cronTz}
                      onChange={(e) => patch({ cronTz: e.target.value })}
                      placeholder={runtimeTimezone || "Timezone"}
                      aria-label="Timezone"
                      className="w-[180px] text-sm"
                    />
                    <p className="text-xs text-muted-foreground">
                      Each rule runs at its times on its days, in this timezone. Add a rule for days with other times.
                    </p>
                  </div>
                )}

                {form.scheduleKind === "cron" && (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <div className="flex-1">
                        <Input
                          value={form.cronExpr}
                          onChange={(e) => patch({ cronExpr: e.target.value })}
                          placeholder="0 7 * * *"
                          className="font-mono text-sm"
                        />
                        <FieldError error={errors.cronExpr} />
                      </div>
                      <Input
                        value={form.cronTz}
                        onChange={(e) => patch({ cronTz: e.target.value })}
                        placeholder={runtimeTimezone || "Timezone"}
                        aria-label="Timezone"
                        className="w-[180px] text-sm"
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Standard 5-field cron expression. Examples: <code className="text-[11px]">0 7 * * *</code> (daily 7am),{" "}
                      <code className="text-[11px]">*/15 * * * *</code> (every 15m),{" "}
                      <code className="text-[11px]">0 9 * * 1</code> (Mondays 9am)
                    </p>
                  </div>
                )}

                {form.scheduleKind === "every" && (
                  <div className="flex gap-2">
                    <Input
                      type="number"
                      min={1}
                      value={form.everyAmount}
                      onChange={(e) => patch({ everyAmount: e.target.value })}
                      className="w-24"
                    />
                    <Select value={form.everyUnit} onValueChange={(v) => patch({ everyUnit: v as CronFormState["everyUnit"] })}>
                      <SelectTrigger className="w-[130px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="seconds">Seconds</SelectItem>
                        <SelectItem value="minutes">Minutes</SelectItem>
                        <SelectItem value="hours">Hours</SelectItem>
                        <SelectItem value="days">Days</SelectItem>
                      </SelectContent>
                    </Select>
                    <FieldError error={errors.everyAmount} />
                  </div>
                )}

                {form.scheduleKind === "at" && (
                  <div className="space-y-2">
                    <Input
                      type="datetime-local"
                      value={form.scheduleAt}
                      onChange={(e) => patch({ scheduleAt: e.target.value })}
                    />
                    <FieldError error={errors.scheduleAt} />
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={form.deleteAfterRun}
                        onCheckedChange={(v) => patch({ deleteAfterRun: v })}
                        id="delete-after"
                      />
                      <Label htmlFor="delete-after" className="text-sm">Delete after run</Label>
                    </div>
                  </div>
                )}
              </div>

              <Separator />

              {/* Execution */}
              <div className="space-y-3">
                <Label className="text-xs text-muted-foreground uppercase tracking-wider">Execution</Label>

                {/* Session target */}
                <div className="space-y-2">
                  <Label>Session target</Label>
                  <div className="flex flex-wrap gap-2">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant={form.sessionTargetKind === "isolated" ? "default" : "outline"}
                          size="sm"
                          onClick={() => patch({ sessionTargetKind: "isolated" })}
                        >
                          Isolated
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="max-w-[200px] text-xs">Runs a dedicated agent turn in its own session. Best for tasks that produce output (reports, checks).</p>
                      </TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant={form.sessionTargetKind === "main" ? "default" : "outline"}
                          size="sm"
                          onClick={() => patch({ sessionTargetKind: "main" })}
                        >
                          Main session
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="max-w-[200px] text-xs">Injects a system event into the main session Sentry pass. Good for nudges and internal state updates.</p>
                      </TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant={form.sessionTargetKind === "session" ? "default" : "outline"}
                          size="sm"
                          onClick={() => patch({ sessionTargetKind: "session" })}
                        >
                          Saved session
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="max-w-[200px] text-xs">Reuses one named session across runs so context carries over. Best when each run should build on the last.</p>
                      </TooltipContent>
                    </Tooltip>
                    {form.sessionTargetKind === "current" && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="default"
                            size="sm"
                            onClick={() => patch({ sessionTargetKind: "current" })}
                          >
                            Current chat
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>
                          <p className="max-w-[200px] text-xs">Bound to the chat this task was created in. Pick another target to move it elsewhere.</p>
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                  {form.sessionTargetKind === "session" && (
                    <div className="space-y-1">
                      <Label htmlFor="session-id" className="text-xs">Session id</Label>
                      <Input
                        id="session-id"
                        value={form.sessionId}
                        onChange={(e) => patch({ sessionId: e.target.value })}
                        placeholder="e.g. weekly-rollup"
                        className="text-sm"
                      />
                      <FieldError error={errors.sessionId} />
                    </div>
                  )}
                </div>

                {/* Agent */}
                <div className="space-y-2">
                  <Label>Agent (optional)</Label>
                  <Select value={form.agentId || "__default__"} onValueChange={(v) => patch({ agentId: v === "__default__" ? "" : v })}>
                    <SelectTrigger>
                      <SelectValue placeholder="Default agent" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__default__">Default agent</SelectItem>
                      {agents.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.name || a.id}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Payload */}
                <div className="space-y-2">
                  <Label>Payload type</Label>
                  {form.sessionTargetKind !== "main" ? (
                    <Tabs value={form.payloadKind} onValueChange={(v) => patch({ payloadKind: v as CronFormState["payloadKind"] })}>
                      <TabsList>
                        <TabsTrigger value="agentTurn">Agent message</TabsTrigger>
                        <TabsTrigger value="systemEvent">System event</TabsTrigger>
                      </TabsList>
                    </Tabs>
                  ) : (
                    <p className="text-xs text-muted-foreground">Main session jobs use system events.</p>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="payload-text">
                    {form.payloadKind === "agentTurn" ? "Message to agent" : "System event text"}
                  </Label>
                  <AutoTextarea
                    id="payload-text"
                    value={form.payloadText}
                    onChange={(v) => patch({ payloadText: v })}
                    placeholder={
                      form.payloadKind === "agentTurn"
                        ? "Give me a morning briefing..."
                        : "Check workspace for new files"
                    }
                  />
                  <FieldError error={errors.payloadText} />
                </div>

                {/* Agent turn options */}
                {form.payloadKind === "agentTurn" && (
                  <div className="space-y-2 pl-3 border-l-2 border-muted">
                    {/* Model override -- uses the full model picker */}
                    <div>
                      <Label className="text-xs">Model override</Label>
                      <div className="mt-1">
                        {form.payloadModel ? (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setShowModelPicker(true)}
                              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-sm hover:bg-muted/50 transition-colors truncate max-w-full"
                            >
                              <span className="truncate">{form.payloadModel.split("/").pop()}</span>
                              <ChevronDown className="w-3 h-3 shrink-0 text-muted-foreground" />
                            </button>
                            <button
                              type="button"
                              onClick={() => patch({ payloadModel: "" })}
                              className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
                              title="Clear model override"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setShowModelPicker(true)}
                            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-sm text-muted-foreground hover:bg-muted/50 transition-colors"
                          >
                            Select model
                            <ChevronDown className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      {/* ModelPickerModal rendered below, outside the Sheet */}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <Label htmlFor="payload-timeout" className="text-xs">Timeout (seconds)</Label>
                        <Input
                          id="payload-timeout"
                          type="number"
                          min={1}
                          value={form.timeoutSeconds}
                          onChange={(e) => patch({ timeoutSeconds: e.target.value })}
                          placeholder="300"
                          className="text-sm"
                        />
                        <FieldError error={errors.timeoutSeconds} />
                      </div>
                      <div>
                        <Label htmlFor="payload-thinking" className="text-xs">Thinking budget</Label>
                        <Input
                          id="payload-thinking"
                          value={form.payloadThinking}
                          onChange={(e) => patch({ payloadThinking: e.target.value })}
                          placeholder="e.g. low, medium, high"
                          className="text-sm"
                        />
                      </div>
                    </div>
                  </div>
                )}

                {/* Wake mode */}
                {form.sessionTargetKind === "main" && (
                  <div className="space-y-2">
                    <Label>Wake mode</Label>
                    <Select value={form.wakeMode} onValueChange={(v) => patch({ wakeMode: v as CronWakeMode })}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="now">Wake immediately</SelectItem>
                        <SelectItem value="next-sentry">Next Sentry pass</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>

              <Separator />

              {/* Delivery */}
              <div className="space-y-3">
                <Label className="text-xs text-muted-foreground uppercase tracking-wider">Delivery</Label>
                <Select
                  value={form.deliveryMode}
                  onValueChange={(v) => patch({ deliveryMode: v as CronDeliveryMode })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No delivery</SelectItem>
                    {(canPostToChat || form.deliveryMode === "chat") && (
                      <SelectItem value="chat">This chat ({chatTitle})</SelectItem>
                    )}
                    {canAnnounce && <SelectItem value="announce">Announce (channel message)</SelectItem>}
                    <SelectItem value="webhook">Webhook (HTTP POST)</SelectItem>
                  </SelectContent>
                </Select>

                {form.deliveryMode === "chat" && (
                  <p className="text-xs text-muted-foreground" data-testid="cron-chat-delivery-note">
                    Each answer is posted into {chatTitle} as the agent&apos;s message. It starts no turn there.
                  </p>
                )}

                {form.deliveryMode === "webhook" && (
                  <div className="space-y-2">
                    <Label htmlFor="delivery-to">Webhook URL</Label>
                    <Input
                      id="delivery-to"
                      value={form.deliveryTo}
                      onChange={(e) => patch({ deliveryTo: e.target.value })}
                      placeholder="https://..."
                    />
                    <FieldError error={errors.deliveryTo} />
                  </div>
                )}

                {form.deliveryMode === "announce" && (
                  <div className="space-y-2">
                    {/* The channel is optional: with none, the runtime keeps results in the job's run history. */}
                    <Label htmlFor="delivery-channel">Channel (optional)</Label>
                    <Input
                      id="delivery-channel"
                      value={form.deliveryChannel}
                      onChange={(e) => patch({ deliveryChannel: e.target.value })}
                      placeholder="e.g. slack, telegram"
                      aria-describedby={keptInRunHistory ? "delivery-channel-note" : undefined}
                    />
                    {keptInRunHistory && (
                      <p id="delivery-channel-note" className="text-xs text-muted-foreground">
                        Results are kept in this task&apos;s run history
                      </p>
                    )}
                    <Label htmlFor="delivery-announce-to">To (optional)</Label>
                    <Input
                      id="delivery-announce-to"
                      value={form.deliveryTo}
                      onChange={(e) => patch({ deliveryTo: e.target.value })}
                      placeholder="e.g. channel:C1234567890"
                    />
                  </div>
                )}

                {form.deliveryMode !== "none" && (
                  <div className="flex items-start gap-3">
                    <Switch
                      checked={form.deliverWhenQuiet}
                      onCheckedChange={(v) => patch({ deliverWhenQuiet: v })}
                      id="cron-deliver-when-quiet"
                    />
                    <div className="space-y-1">
                      <Label htmlFor="cron-deliver-when-quiet">Send when there is nothing to report</Label>
                      <p className="text-xs text-muted-foreground">
                        Keeps the schedule visible: a quiet run still arrives, saying there is nothing
                        to report. Turn off to hear from this task only when it has something to say.
                      </p>
                    </div>
                  </div>
                )}
              </div>

              <Separator />

              {/* Failure alerts */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <Label className="text-xs text-muted-foreground uppercase tracking-wider">Failure alerts</Label>
                  <Switch
                    checked={form.failureAlertEnabled}
                    onCheckedChange={(v) => patch({ failureAlertEnabled: v })}
                  />
                </div>
                {form.failureAlertEnabled && (
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <Label className="text-xs">After consecutive errors</Label>
                      <Input
                        type="number"
                        min={1}
                        value={form.failureAlertAfter}
                        onChange={(e) => patch({ failureAlertAfter: e.target.value })}
                      />
                    </div>
                    <div>
                      <Label className="text-xs">Cooldown (seconds)</Label>
                      <Input
                        type="number"
                        min={0}
                        value={form.failureAlertCooldownSeconds}
                        onChange={(e) => patch({ failureAlertCooldownSeconds: e.target.value })}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Enabled */}
              <div className="flex items-center gap-3">
                <Switch
                  checked={form.enabled}
                  onCheckedChange={(v) => patch({ enabled: v })}
                  id="cron-enabled"
                />
                <Label htmlFor="cron-enabled">Enabled</Label>
              </div>

              {!isEdit && (
                <Button variant="link" size="sm" className="px-0" onClick={() => setShowPresets(true)}>
                  Back to templates
                </Button>
              )}
            </>
          )}
        </div> : editingJob ? (
          <div className="py-4">
            <EntityProjectsTab entityType="scheduled_task" entityId={editingJob.id} entityLabel={`scheduled task '${editingJob.name}'`} />
          </div>
        ) : null}

        {activeTab === "details" && <SheetFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {(!showPresets || isEdit) && (
            <Button onClick={handleSubmit} disabled={busy}>
              {busy ? "Saving..." : isEdit ? "Update" : "Create"}
            </Button>
          )}
        </SheetFooter>}
      </SheetContent>
    </Sheet>

    {/* ModelPickerModal portals to document.body, but Radix Sheet
        sets pointer-events:none on body. Override it while picker is open. */}
    {showModelPicker && (
      <ModelPickerPortal
        models={models}
        providers={providers}
        currentModel={form.payloadModel || undefined}
        onSelect={(modelId) => {
          patch({ payloadModel: modelId });
          setShowModelPicker(false);
        }}
        onClear={form.payloadModel ? () => {
          patch({ payloadModel: "" });
          setShowModelPicker(false);
        } : undefined}
        onClose={() => setShowModelPicker(false)}
      />
    )}
    </>
  );
}
