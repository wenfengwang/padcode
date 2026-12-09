import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { ConfigLayers } from "@paddockai/client";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import {
  removeAgentMcpServer,
  setAgentMcpServer,
  setAgentMcpServerEnabled,
  updateAgentConfig,
} from "../../padcodeApi";
import { agentConfigAtom } from "../../state/agents";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { apiFailureMessage, toastApiError } from "./apiFeedback";

function parseEnvLines(text: string): Record<string, string> | string {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const separator = line.indexOf("=");
    if (separator <= 0) return line;
    env[line.slice(0, separator).trim()] = line.slice(separator + 1);
  }
  return env;
}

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

function ConfigSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-2">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  );
}

function McpServers({
  agentId,
  config,
  onChanged,
}: {
  readonly agentId: string;
  readonly config: ConfigLayers;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const ownNames = new Set(
    config.agent.mcpServers.flatMap((entry) => ("transport" in entry ? [entry.name] : [])),
  );

  const run = async (title: string, action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      onChanged();
      return true;
    } catch (cause) {
      toastApiError(title, cause);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    const trimmed = target.trim();
    const [command = "", ...args] = commandWords(trimmed);
    const added = await run(gt`Could not add MCP server`, () =>
      setAgentMcpServer(
        agentId,
        name.trim(),
        transport === "http" ? { transport, url: trimmed } : { transport, command, args },
      ),
    );
    if (added) {
      setName("");
      setTarget("");
    }
  };

  return (
    <ConfigSection title={gt`MCP servers`}>
      {config.merged.mcpServers.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No MCP servers.</T>
        </p>
      ) : (
        <ul className="grid gap-1.5">
          {config.merged.mcpServers.map((server) => (
            <li key={server.name} className="flex items-center gap-2 text-sm">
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
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{server.name}</span>
                <span className="text-muted-foreground">
                  {" · "}
                  {server.transport === "http"
                    ? server.url
                    : [server.command, ...(server.args ?? [])].join(" ")}
                </span>
              </span>
              {ownNames.has(server.name) ? (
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
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <form
        className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,10rem)_auto_minmax(0,1fr)_auto]"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <Input
          aria-label={gt`MCP server name`}
          placeholder={gt`Name`}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Select
          value={transport}
          onValueChange={(value) => {
            if (value === "stdio" || value === "http") setTransport(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Transport`}>
            <SelectValue>{transport}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="stdio">stdio</SelectItem>
            <SelectItem value="http">http</SelectItem>
          </SelectPopup>
        </Select>
        <Input
          aria-label={transport === "http" ? gt`MCP server URL` : gt`MCP server command`}
          placeholder={transport === "http" ? "https://…" : gt`command and arguments`}
          value={target}
          onChange={(event) => setTarget(event.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={busy || name.trim() === "" || target.trim() === ""}
        >
          <T>Add</T>
        </Button>
      </form>
    </ConfigSection>
  );
}

function EnvAndRules({
  agentId,
  config,
  onChanged,
}: {
  readonly agentId: string;
  readonly config: ConfigLayers;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const [env, setEnv] = useState(() =>
    Object.entries(config.agent.env)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n"),
  );
  const [allow, setAllow] = useState(() => (config.agent.rules?.allow ?? []).join("\n"));
  const [deny, setDeny] = useState(() => (config.agent.rules?.deny ?? []).join("\n"));
  const [saving, setSaving] = useState(false);
  const [envError, setEnvError] = useState<string | null>(null);

  const save = async (patch: Parameters<typeof updateAgentConfig>[1]) => {
    setSaving(true);
    try {
      await updateAgentConfig(agentId, patch);
      onChanged();
    } catch (cause) {
      toastApiError(gt`Could not save the agent config`, cause);
    } finally {
      setSaving(false);
    }
  };

  const saveEnv = () => {
    const parsed = parseEnvLines(env);
    if (typeof parsed === "string") {
      setEnvError(gt`Use KEY=value on each line: ${{ line: parsed }}`);
      return;
    }
    setEnvError(null);
    void save({ env: parsed });
  };

  const saveRules = () => {
    const rules = { allow: ruleLines(allow), deny: ruleLines(deny) };
    void save({ rules: rules.allow.length === 0 && rules.deny.length === 0 ? null : rules });
  };

  return (
    <>
      <ConfigSection title={gt`Environment variables`}>
        <Textarea
          aria-label={gt`Environment variables`}
          placeholder={gt`KEY=value`}
          rows={4}
          value={env}
          onChange={(event) => setEnv(event.target.value)}
        />
        {envError !== null ? <p className="text-xs text-destructive">{envError}</p> : null}
        <div className="flex justify-end">
          <Button size="sm" variant="outline" disabled={saving} onClick={saveEnv}>
            <T>Save variables</T>
          </Button>
        </div>
      </ConfigSection>
      <ConfigSection title={gt`Rules`}>
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor={`agent-rules-allow-${agentId}`}>
              <T>Allow</T>
            </Label>
            <Textarea
              id={`agent-rules-allow-${agentId}`}
              rows={4}
              value={allow}
              onChange={(event) => setAllow(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`agent-rules-deny-${agentId}`}>
              <T>Deny</T>
            </Label>
            <Textarea
              id={`agent-rules-deny-${agentId}`}
              rows={4}
              value={deny}
              onChange={(event) => setDeny(event.target.value)}
            />
          </div>
        </div>
        <div className="flex justify-end">
          <Button size="sm" variant="outline" disabled={saving} onClick={saveRules}>
            <T>Save rules</T>
          </Button>
        </div>
      </ConfigSection>
    </>
  );
}

export function AgentConfigDialog({
  agentId,
  label,
  onClose,
}: {
  readonly agentId: string;
  readonly label: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const result = useAtomValue(agentConfigAtom(agentId));
  const refresh = useAtomRefresh(agentConfigAtom(agentId));
  const error = apiFailureMessage(result);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt`Configure ${{ label }}`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-5">
            {error !== null ? (
              <p className="text-sm text-destructive">{error}</p>
            ) : AsyncResult.isSuccess(result) ? (
              <>
                <McpServers agentId={agentId} config={result.value} onChanged={refresh} />
                <EnvAndRules agentId={agentId} config={result.value} onChanged={refresh} />
              </>
            ) : (
              <Spinner size="sm" tone="muted" />
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            <T>Done</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
