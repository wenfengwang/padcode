import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { ConfigLayers } from "@paddockai/client";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  BracesIcon,
  ChevronRightIcon,
  type LucideIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import {
  removeAgentMcpServer,
  setAgentMcpServer,
  setAgentMcpServerEnabled,
  updateAgentConfig,
} from "../../padcodeApi";
import { agentConfigAtom } from "../../state/agents";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { apiFailureMessage, toastApiError } from "./apiFeedback";
import { SettingsSection } from "./settingsLayout";

function commandWords(text: string): string[] {
  const words: string[] = [];
  for (const match of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    words.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return words;
}

function ruleLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

interface FoldProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

function revealEditor(panel: HTMLDivElement | null) {
  panel?.scrollIntoView({ block: "nearest" });
}

function ConfigRow({
  icon: Icon,
  title,
  summary,
  open,
  onOpenChange,
  children,
}: FoldProps & {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly summary: string;
  readonly children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      onKeyDown={(event) => {
        if (
          !open ||
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        onOpenChange(false);
        trigger.current?.focus();
      }}
    >
      <CollapsibleTrigger
        ref={trigger}
        className="group/row flex min-h-13 w-full items-center gap-2.75 px-3.75 py-2.5 text-start text-sm font-medium outline-none hover:bg-foreground/3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @max-[440px]/config:gap-1.75 @max-[440px]/config:px-2.5"
      >
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.8} />
        <span className="min-w-0 wrap-anywhere">{title}</span>
        <span className="ms-auto shrink-0 text-xs font-normal text-muted-foreground">
          {summary}
        </span>
        <ChevronRightIcon
          aria-hidden
          className="size-3.75 shrink-0 text-muted-foreground group-aria-expanded/row:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <div ref={revealEditor} className="px-3.75 pb-3.75 @min-[560px]/config:ps-10.5">
          {children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

interface EditorProps extends FoldProps {
  readonly busy: boolean;
  readonly save: (patch: Parameters<typeof updateAgentConfig>[1]) => Promise<boolean>;
}

interface Variable {
  readonly id: number;
  readonly name: string;
  readonly value: string;
}

const variableColumns = "grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2";

function EnvironmentVariables({
  env,
  save,
  busy,
  ...fold
}: EditorProps & { readonly env: ConfigLayers["agent"]["env"] }) {
  const gt = useGT();
  const [draft, setDraft] = useState<readonly Variable[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const entries = Object.entries(env);
  const rows =
    draft ??
    (entries.length === 0
      ? [{ id: 0, name: "", value: "" }]
      : entries.map(([name, value], id) => ({ id, name, value })));

  const change = (next: readonly Variable[] | null) => {
    setError(null);
    setDraft(next);
  };
  const update = (id: number, patch: Partial<Pick<Variable, "name" | "value">>) => {
    change(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };
  const close = () => {
    change(null);
    fold.onOpenChange(false);
  };
  const submit = async () => {
    const names = rows.map((row) => row.name.trim());
    if (names.some((name) => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))) {
      setError(
        gt`Use letters, numbers and underscores. Start each name with a letter or underscore.`,
      );
      return;
    }
    if (new Set(names).size !== names.length) {
      setError(gt`Each variable needs a unique name.`);
      return;
    }
    if (
      await save({ env: Object.fromEntries(rows.map((row, index) => [names[index], row.value])) })
    )
      close();
  };

  return (
    <ConfigRow
      {...fold}
      icon={BracesIcon}
      title={gt`Environment variables`}
      summary={entries.length === 0 ? gt`None` : gt`${{ count: entries.length }} set`}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="pt-1.5 pb-2 text-xs text-muted-foreground">
          <T>
            For settings that aren't sensitive. Values stay visible here, and the agent can read
            them. Put keys and tokens in Secrets.
          </T>
        </p>
        <div className="grid gap-1.75">
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No environment variables.</T>
            </p>
          ) : (
            <div className={`${variableColumns} text-xs text-muted-foreground`}>
              <span>
                <T>Name</T>
              </span>
              <span>
                <T>Value</T>
              </span>
              <span className="w-8 sm:w-7" />
            </div>
          )}
          {rows.map((row, index) => (
            <div key={row.id} className={variableColumns}>
              <Input
                font="mono"
                autoComplete="off"
                spellCheck={false}
                autoFocus={draft !== null && row.name === "" && index === rows.length - 1}
                aria-label={gt`Variable name ${{ number: index + 1 }}`}
                placeholder={gt`NAME`}
                disabled={busy}
                value={row.name}
                onChange={(event) => update(row.id, { name: event.target.value })}
              />
              <Input
                font="mono"
                autoComplete="off"
                spellCheck={false}
                aria-label={gt`Variable value ${{ number: index + 1 }}`}
                placeholder={gt`Value`}
                disabled={busy}
                value={row.value}
                onChange={(event) => update(row.id, { value: event.target.value })}
              />
              <Button
                size="icon-sm"
                variant="ghost-destructive"
                aria-label={gt`Remove variable ${{ number: index + 1 }}`}
                disabled={busy}
                onClick={() => change(rows.filter(({ id }) => id !== row.id))}
              >
                <XIcon aria-hidden className="size-3.75" />
              </Button>
            </div>
          ))}
        </div>
        {error !== null ? (
          <p role="alert" className="mt-1.5 text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={busy}
            onClick={() =>
              change([...rows, { id: (rows.at(-1)?.id ?? -1) + 1, name: "", value: "" }])
            }
          >
            <PlusIcon aria-hidden className="size-3.75" />
            <T>Add variable</T>
          </Button>
          <div className="ms-auto flex items-center gap-2">
            <Button size="sm" variant="ghost" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={busy} aria-label={gt`Save variables`}>
              <T>Save</T>
            </Button>
          </div>
        </div>
      </form>
    </ConfigRow>
  );
}

function McpServers({
  agentId,
  config,
  busy,
  run,
  ...fold
}: FoldProps & {
  readonly agentId: string;
  readonly config: ConfigLayers;
  readonly busy: boolean;
  readonly run: (title: string, action: () => Promise<ConfigLayers>) => Promise<boolean>;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"stdio" | "http">("stdio");
  const [target, setTarget] = useState("");
  const servers = config.agent.mcpServers;
  const canAdd = !busy && name.trim() !== "" && target.trim() !== "";
  const add = async () => {
    if (!canAdd) return;
    const trimmed = target.trim();
    const [command = "", ...args] = commandWords(trimmed);
    const added = await run(gt`Could not add MCP server`, () =>
      setAgentMcpServer(
        agentId,
        name.trim(),
        kind === "http" ? { kind, url: trimmed } : { kind, command, args },
      ),
    );
    if (added) {
      setName("");
      setTarget("");
    }
  };

  return (
    <ConfigRow
      {...fold}
      icon={PlugIcon}
      title={gt`MCP servers`}
      summary={gt`${{ count: servers.filter((server) => server.enabled).length }} enabled`}
    >
      {servers.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No MCP servers.</T>
        </p>
      ) : (
        <ul className="grid gap-1.5">
          {servers.map((server) => (
            <li key={server.name} className="flex min-h-9 min-w-0 items-center gap-2 text-sm">
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{server.name}</div>
                <div className="truncate text-xs text-muted-foreground">
                  {server.kind === "http"
                    ? server.url
                    : [server.command, ...(server.args ?? [])].join(" ")}
                </div>
              </div>
              <Button
                size="xs"
                variant="ghost-destructive"
                disabled={busy}
                aria-label={gt`Remove ${{ name: server.name }}`}
                onClick={() =>
                  void run(gt`Could not remove MCP server`, () =>
                    removeAgentMcpServer(agentId, server.name),
                  )
                }
              >
                <T>Remove</T>
              </Button>
              <Switch
                size="sm"
                checked={server.enabled}
                disabled={busy}
                aria-label={gt`Enable ${{ name: server.name }}`}
                onCheckedChange={(enabled) =>
                  void run(gt`Could not update MCP server`, () =>
                    setAgentMcpServerEnabled(agentId, server.name, enabled),
                  )
                }
              />
            </li>
          ))}
        </ul>
      )}
      <form
        className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 @min-[560px]/config:grid-cols-[minmax(0,10rem)_auto_minmax(0,1fr)_auto]"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <Input
          aria-label={gt`MCP server name`}
          placeholder={gt`Name`}
          disabled={busy}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Select
          value={kind}
          disabled={busy}
          onValueChange={(value) => {
            if (value === "stdio" || value === "http") setKind(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Transport`} className="min-w-0">
            <SelectValue>{kind}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="stdio">stdio</SelectItem>
            <SelectItem value="http">http</SelectItem>
          </SelectPopup>
        </Select>
        <Input
          aria-label={kind === "http" ? gt`MCP server URL` : gt`MCP server command`}
          placeholder={kind === "http" ? "https://…" : gt`command and arguments`}
          disabled={busy}
          value={target}
          onChange={(event) => setTarget(event.target.value)}
        />
        <Button type="submit" size="sm" variant="outline" disabled={!canAdd}>
          <T>Add</T>
        </Button>
      </form>
    </ConfigRow>
  );
}

function Permissions({
  agentId,
  rules,
  save,
  busy,
  ...fold
}: EditorProps & { readonly agentId: string; readonly rules: ConfigLayers["agent"]["rules"] }) {
  const gt = useGT();
  const [draft, setDraft] = useState<{ allow: string; deny: string } | null>(null);
  const values = draft ?? {
    allow: rules?.allow.join("\n") ?? "",
    deny: rules?.deny.join("\n") ?? "",
  };
  const close = () => {
    setDraft(null);
    fold.onOpenChange(false);
  };
  const saveRules = async () => {
    const allow = ruleLines(values.allow);
    const deny = ruleLines(values.deny);
    if (await save({ rules: allow.length === 0 && deny.length === 0 ? null : { allow, deny } }))
      close();
  };

  return (
    <ConfigRow
      {...fold}
      icon={ShieldCheckIcon}
      title={gt`Permissions`}
      summary={rules?.allow.length || rules?.deny.length ? gt`Custom` : gt`Default`}
    >
      <div className="grid gap-3 @min-[440px]/config:grid-cols-2">
        <div className="grid content-start gap-1.5">
          <Label htmlFor={`agent-rules-allow-${agentId}`}>
            <T>Allow</T>
          </Label>
          <Textarea
            id={`agent-rules-allow-${agentId}`}
            rows={2}
            spellCheck={false}
            disabled={busy}
            value={values.allow}
            onChange={(event) => setDraft({ ...values, allow: event.target.value })}
          />
        </div>
        <div className="grid content-start gap-1.5">
          <Label htmlFor={`agent-rules-deny-${agentId}`}>
            <T>Deny</T>
          </Label>
          <Textarea
            id={`agent-rules-deny-${agentId}`}
            rows={2}
            spellCheck={false}
            disabled={busy}
            value={values.deny}
            onChange={(event) => setDraft({ ...values, deny: event.target.value })}
          />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <p className="me-auto text-xs text-muted-foreground">
          <T>One rule per line.</T>
        </p>
        <Button size="sm" variant="ghost" disabled={busy} onClick={close}>
          <T>Cancel</T>
        </Button>
        <Button
          size="sm"
          disabled={busy}
          aria-label={gt`Save rules`}
          onClick={() => void saveRules()}
        >
          <T>Save</T>
        </Button>
      </div>
    </ConfigRow>
  );
}

type ConfigSection = "env" | "mcp" | "permissions";

function ConfigurationRows({
  agentId,
  config,
  refreshing,
  onChanged,
}: {
  readonly agentId: string;
  readonly config: ConfigLayers;
  readonly refreshing: boolean;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<ConfigSection | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = saving || refreshing;
  const row = (section: ConfigSection) => ({
    open: expanded === section,
    onOpenChange: (open: boolean) =>
      setExpanded((current) => (open ? section : current === section ? null : current)),
    busy,
  });
  const run = async (title: string, action: () => Promise<ConfigLayers>) => {
    if (busy) return false;
    setSaving(true);
    try {
      await action();
    } catch (cause) {
      toastApiError(title, cause);
      setSaving(false);
      return false;
    }
    setSaving(false);
    onChanged();
    return true;
  };
  const save = (patch: Parameters<typeof updateAgentConfig>[1]) =>
    run(gt`Could not save the server configuration`, () => updateAgentConfig(agentId, patch));

  return (
    <>
      <EnvironmentVariables {...row("env")} env={config.agent.env} save={save} />
      <McpServers {...row("mcp")} agentId={agentId} config={config} run={run} />
      <Permissions
        {...row("permissions")}
        agentId={agentId}
        rules={config.agent.rules}
        save={save}
      />
    </>
  );
}

export function ServerConfiguration({ agentId }: { readonly agentId: string }) {
  const gt = useGT();
  const result = useAtomValue(agentConfigAtom(agentId));
  const refresh = useAtomRefresh(agentConfigAtom(agentId));
  const error = apiFailureMessage(result);
  const config = AsyncResult.getOrElse(result, () => null);
  return (
    <SettingsSection
      title={gt`Configuration`}
      aria-label={gt`Configuration`}
      className="group/config @container/config"
      titleAction={
        config !== null && error === null ? (
          <div className="pointer-fine:opacity-0 group-hover/config:opacity-100 focus-within:opacity-100">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Refresh configuration`}
              title={gt`Refresh configuration`}
              disabled={result.waiting}
              onClick={refresh}
            >
              {result.waiting ? <Spinner size="sm" /> : <RefreshCwIcon aria-hidden />}
            </Button>
          </div>
        ) : null
      }
    >
      {error !== null ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 px-4 py-3 text-sm text-destructive"
        >
          <span className="min-w-0 wrap-anywhere">{error}</span>
          <Button size="sm" variant="outline" disabled={result.waiting} onClick={refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      {config !== null ? (
        <div
          hidden={error !== null}
          className="divide-y divide-border/50 overflow-hidden rounded-[inherit]"
        >
          <ConfigurationRows
            key={agentId}
            agentId={agentId}
            config={config}
            refreshing={result.waiting}
            onChanged={refresh}
          />
        </div>
      ) : error === null ? (
        <div className="px-4 py-3">
          <Spinner size="sm" tone="muted" />
        </div>
      ) : null}
    </SettingsSection>
  );
}
