import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { canUpgradeAgent } from "@t3tools/client-runtime/agent-template";
import {
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { providerIconDriverKind } from "@t3tools/client-runtime/state/provider-instance-display";
import { sessionPermissionsUnavailableMessage } from "@t3tools/shared/authScopeOptions";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";
import { View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m } from "../../i18n/messages";

import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { toPadcodeApiError } from "../../padcodeApi";
import {
  agentHarnessRowsAtom,
  noTemplateAtom,
  padcodeTemplateAtom,
  refreshAgentHarnesses,
} from "../../state/agentDetail";
import { useAgentAccess } from "../../state/agentFiles";
import { agentSandboxLabel } from "@t3tools/client-runtime/agents/sandbox-status";
import {
  agentCommands,
  agentDirectoryAtom,
  agentSandboxStatusAtom,
  refreshAgentModels,
} from "../../state/agents";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { ConnectionEnvironmentRow } from "../connection/ConnectionEnvironmentRow";
import { EnvironmentRoutesSection } from "./EnvironmentRoutesSection";
import { MachinesSection } from "./MachinesSection";
import { OutdatedServerUpdateSection } from "./OutdatedServerUpdateSection";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  canMaintainEnvironment,
  canUpdateEnvironmentProvider,
  supportsEnvironmentUpdate,
} from "./environment-maintenance";
import { environmentReleaseCheckAtom, releaseCheckValue } from "./environmentUpdateCheck";
import { leaveSettingsPage } from "./settings-navigation";

export function SettingsEnvironmentDetailRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
}>) {
  return (
    <EnvironmentDetail
      key={route.params.environmentId}
      environmentId={route.params.environmentId}
    />
  );
}

function EnvironmentDetail({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const connections = useRemoteConnections();
  const navigation = useNavigation();
  const environment = connections.connectedEnvironments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const agents = useAtomValue(agentDirectoryAtom);
  const agent = AsyncResult.isSuccess(agents)
    ? (agents.value.find((entry) => entry.environmentId === environmentId)?.agent ?? null)
    : null;
  const sandbox = useAtomValue(agentSandboxStatusAtom(environmentId));
  const agentAccess = useAgentAccess(environmentId);
  const templateResult = useAtomValue(agent === null ? noTemplateAtom : padcodeTemplateAtom);
  const template = AsyncResult.getOrElse(templateResult, () => null);
  const harnessResult = useAtomValue(agentHarnessRowsAtom(agent === null ? null : environmentId));
  const harnessRows = AsyncResult.getOrElse(harnessResult, () => []);
  const agentReadFailure = AsyncResult.isFailure(templateResult)
    ? templateResult.cause
    : AsyncResult.isFailure(harnessResult)
      ? harnessResult.cause
      : null;
  const [upgrading, setUpgrading] = useState(false);
  const upgradingRef = useRef(false);
  const session = useAtomValue(environmentSession.sessionStateValueAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const updateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const outdated =
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry
      .serverUpdateRequired === true;
  const updateServer = useAtomCommand(serverEnvironment.updateServer);
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const [connectionExpanded, setConnectionExpanded] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const refreshAgentCatalog = useAtomCommand(refreshAgentModels, { reportFailure: false });
  const pendingRef = useRef(false);
  const [updatingProviders, setUpdatingProviders] = useState<
    ReadonlySet<ServerProvider["instanceId"]>
  >(() => new Set());
  const updatingProvidersRef = useRef(new Set<ServerProvider["instanceId"]>());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [releaseCheck, checkRelease] = useAtom(environmentReleaseCheckAtom(environmentId), {
    mode: "promiseExit",
  });
  const release = releaseCheckValue(releaseCheck);

  const connected = environment?.isEnabled === true && environment.connectionState === "connected";
  const allowed =
    agent !== null
      ? agentAccess.canOperateThreads
      : !AsyncResult.isFailure(sessionResult) && canMaintainEnvironment(session, connected);
  const running = updateState.status === "running";
  const providerBusy =
    config?.providers.some(
      (provider) =>
        provider.updateState?.status === "running" || provider.updateState?.status === "queued",
    ) ?? false;
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canRead =
    useEnvironmentScope(environmentId, AuthOrchestrationReadScope) ||
    (agent !== null && agentAccess.canReadFiles);
  // Provider updates run concurrently on the server; only environment-wide actions wait for them.
  const providerUpdateBlocked = !connected || pending !== null || running;
  const busy = providerUpdateBlocked || providerBusy || updatingProviders.size > 0;
  const disabled = !allowed || busy;
  const version = agent !== null ? agent.template?.version : config?.environment.serverVersion;
  const agentUpgradable = agent !== null && canUpgradeAgent(agent, template);
  const checkedRelease = release?.fromVersion === version ? release : null;
  const capabilities = config?.environment.capabilities;
  const managedPolicy = config?.managedPolicy;
  const supportUrl = managedPolicy?.supportUrl;
  // The server refuses checks and installs; say so instead of offering them.
  const updatesDenial = managedUpdatesDenial(managedPolicy, messages);

  async function run(label: string, action: () => Promise<void>) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(label);
    setError(null);
    setNotice(null);
    const result = await settlePromise(action);
    pendingRef.current = false;
    setPending(null);
    reportFailure(result);
  }

  function reportFailure(result: Awaited<ReturnType<typeof settlePromise>>) {
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : gt`The action could not be completed. Try again.`,
      );
    }
  }

  function requestServerUpdate() {
    const targetVersion = checkedRelease?.targetVersion;
    if (disabled || !targetVersion || !capabilities || !supportsEnvironmentUpdate(capabilities))
      return;
    Dialog.alert(
      environment
        ? gt`Update ${{ environment: environment.environmentLabel }}?`
        : gt`Update server?`,
      capabilities.serverSelfUpdate === "desktop-managed"
        ? gt`Install ${{ product: "Padcode" }} ${{ version: targetVersion }}. The desktop app will close and relaunch. Running sessions may be interrupted.`
        : gt`Install ${{ product: "Padcode" }} ${{ version: targetVersion }}. The server will restart and reconnect. Running sessions may be interrupted.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, install an update" })`Update`,
          onPress: () =>
            void run("server", async () => {
              if (
                AsyncResult.isFailure(
                  appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
                ) ||
                !canMaintainEnvironment(
                  appAtomRegistry.get(environmentSession.sessionStateValueAtom(environmentId)),
                  connected,
                )
              )
                return;
              const result = await updateServer({
                environmentId,
                input: { targetVersion },
              });
              if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
              setNotice(gt`Updated to ${{ version: result.value.targetVersion }}.`);
            }),
        },
      ],
    );
  }

  function requestProviderUpdate(provider: ServerProvider) {
    const instanceId = provider.instanceId;
    if (
      providerUpdateBlocked ||
      pendingRef.current ||
      updatingProvidersRef.current.has(instanceId) ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope) ||
      !canUpdateEnvironmentProvider(provider)
    )
      return;
    updatingProvidersRef.current.add(instanceId);
    setUpdatingProviders((previous) => new Set(previous).add(instanceId));
    setError(null);
    setNotice(null);
    void settlePromise(async () => {
      const result = await updateProvider({
        environmentId,
        input: { provider: provider.driver, instanceId },
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
    }).then((result) => {
      updatingProvidersRef.current.delete(instanceId);
      setUpdatingProviders((previous) => {
        const next = new Set(previous);
        next.delete(instanceId);
        return next;
      });
      reportFailure(result);
    });
  }

  const refreshTemplate = useAtomRefresh(agent === null ? noTemplateAtom : padcodeTemplateAtom);

  function failureText(cause: Cause.Cause<unknown>) {
    const squashed = Cause.squash(cause);
    return squashed instanceof Error
      ? (errorDisplayMessage(squashed, messages) ?? squashed.message)
      : gt`The action could not be completed. Try again.`;
  }
  const shownError = error ?? (agentReadFailure === null ? null : failureText(agentReadFailure));

  function modelCountText(instanceId: ServerProvider["instanceId"]) {
    const count = harnessRows.find((row) => row.provider.instanceId === instanceId)?.modelCount;
    return count === null || count === undefined
      ? null
      : gt`${plural(
          { count },
          { one: part`${{ count }} model`, other: part`${{ count }} models` },
        )}`;
  }

  function upgrade(label: string) {
    if (agent?.role !== "owner" || !agentUpgradable || upgradingRef.current) return;
    upgradingRef.current = true;
    setUpgrading(true);
    void runAtomCommand(
      appAtomRegistry,
      agentCommands.upgrade,
      { environmentId },
      { reportFailure: false },
    ).then((result) => {
      upgradingRef.current = false;
      setUpgrading(false);
      if (result._tag === "Success") refreshAgentHarnesses(environmentId);
      else
        Dialog.alert(
          gt`Could not upgrade ${{ label }}`,
          toPadcodeApiError(squashAtomCommandFailure(result)).message,
        );
    });
  }

  return (
    <SettingsScreen title={environment?.environmentLabel ?? gt`Server`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <Text className="text-base text-foreground-muted">
            <T>This server is no longer saved on this device.</T>
          </Text>
        ) : (
          <>
            <SettingsSection title={gt`Connection`}>
              <ConnectionEnvironmentRow
                environment={environment}
                expanded={connectionExpanded}
                onToggle={() => setConnectionExpanded((value) => !value)}
                connectionReadOnly
                onReconnect={connections.onReconnectEnvironment}
                onRemove={(id) =>
                  connections.onRemoveEnvironmentPress(id, () => {
                    if (navigation.isFocused())
                      leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsEnvironments");
                  })
                }
                onSetEnabled={connections.onSetEnvironmentEnabled}
                onUpdate={connections.onUpdateEnvironment}
              />
              {agent?.role === "owner" ? (
                <SettingsActionRow
                  icon="person.2"
                  label={gt`Members`}
                  onPress={() => navigation.navigate("ServerMembers", { environmentId })}
                />
              ) : null}
            </SettingsSection>
            <EnvironmentRoutesSection environmentId={environmentId} connected={connected} />
            {outdated ? (
              <OutdatedServerUpdateSection
                environmentId={environmentId}
                label={environment.environmentLabel}
              />
            ) : !connected ? (
              <Text className="px-2 text-sm text-foreground-muted">
                <T>Connect to this server to manage it.</T>
              </Text>
            ) : !allowed && agent !== null ? (
              <Text className="px-2 text-sm text-foreground-muted">
                {agentAccess.error ??
                  sessionPermissionsUnavailableMessage(
                    { connected, failed: false, rejected: false },
                    messages,
                  )}
              </Text>
            ) : !allowed ? (
              <Text className="px-2 text-sm text-foreground-muted">
                {AsyncResult.isFailure(sessionResult) || session === null || !session.authenticated
                  ? sessionPermissionsUnavailableMessage(
                      {
                        connected,
                        failed: AsyncResult.isFailure(sessionResult),
                        rejected:
                          !AsyncResult.isFailure(sessionResult) && session?.authenticated === false,
                      },
                      messages,
                    )
                  : gt`This connection does not have permission to manage this server.`}
              </Text>
            ) : null}
            {shownError ? (
              <Text selectable className="px-2 text-sm text-danger-foreground">
                {shownError}
              </Text>
            ) : null}
            {notice ? <Text className="px-2 text-sm text-foreground-muted">{notice}</Text> : null}
            {(config || agent) && !outdated ? (
              <>
                <SettingsSection title="Padcode">
                  <View className="gap-1 p-4">
                    <Text className="text-base text-foreground">
                      {version === undefined ? (
                        gt`No template`
                      ) : (
                        <T>
                          Version <Var>{version}</Var>
                        </T>
                      )}
                    </Text>
                    {sandbox ? (
                      <Text className="text-sm text-foreground-muted">
                        {agentSandboxLabel(sandbox, messages).text}
                      </Text>
                    ) : null}
                    {managedPolicy ? (
                      <Text className="text-sm text-foreground-muted">
                        <T>
                          Managed by <Var>{managedPolicy.organization}</Var>
                        </T>
                      </Text>
                    ) : null}
                    {updatesDenial ? (
                      <Text className="text-sm text-foreground-muted">{updatesDenial}</Text>
                    ) : null}
                    {running ? (
                      <Text className="text-sm text-foreground-muted">
                        {updateState.stage === "resuming"
                          ? gt`Restarting and reconnecting…`
                          : gt`Downloading update…`}
                      </Text>
                    ) : updateState.status === "failed" ? (
                      <Text selectable className="text-sm text-danger-foreground">
                        {serverUpdateFailureText(updateState, messages)}
                      </Text>
                    ) : null}
                    {agent && template && agent.template?.name === template.name ? (
                      <Text className="text-sm text-foreground-muted">
                        {agentUpgradable
                          ? gt`Version ${{ version: template.version }} is available.`
                          : gt`You are up to date.`}
                      </Text>
                    ) : null}
                    {checkedRelease && !updatesDenial ? (
                      <Text className="text-sm text-foreground-muted">
                        {checkedRelease.targetVersion
                          ? gt`Version ${{ version: checkedRelease.targetVersion }} is available.`
                          : gt`You are up to date.`}
                      </Text>
                    ) : null}
                    {config &&
                    checkedRelease?.targetVersion &&
                    !updatesDenial &&
                    !supportsEnvironmentUpdate(config.environment.capabilities) ? (
                      <Text className="text-sm text-foreground-muted">
                        {capabilities?.serverSelfUpdate === "desktop-managed"
                          ? gt`Update the desktop app on this machine.`
                          : gt`Update and restart ${{ product: "Padcode" }} on this server.`}
                      </Text>
                    ) : null}
                  </View>
                  {supportUrl ? (
                    <SettingsActionRow
                      icon="questionmark.bubble"
                      label={gt`Get help from ${{ organization: managedPolicy.organization }}`}
                      onPress={() => void tryOpenExternalUrl(supportUrl)}
                    />
                  ) : null}
                  {updatesDenial ? null : (
                    <SettingsActionRow
                      icon="arrow.clockwise"
                      label={gt`Check for updates`}
                      disabled={disabled}
                      loading={pending === "check" || (agent !== null && templateResult.waiting)}
                      onPress={() => {
                        if (disabled) return;
                        if (agent) {
                          refreshTemplate();
                          return;
                        }
                        if (!config) return;
                        const fromVersion = config.environment.serverVersion;
                        void run("check", async () => {
                          const exit = await checkRelease(async () => fromVersion);
                          // `run` owns the error message, so a failed lookup rethrows to it.
                          if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
                        });
                      }}
                    />
                  )}
                  {agent?.role === "owner" && agentUpgradable ? (
                    <SettingsActionRow
                      icon="arrow.up.circle"
                      label={upgrading ? gt`Upgrading…` : gt`Upgrade`}
                      disabled={!allowed || upgrading}
                      loading={upgrading}
                      onPress={() => upgrade(environment.environmentLabel)}
                    />
                  ) : null}
                  {config &&
                  checkedRelease?.targetVersion &&
                  !updatesDenial &&
                  supportsEnvironmentUpdate(config.environment.capabilities) ? (
                    <SettingsActionRow
                      icon="arrow.up.circle"
                      label={gt`Update to ${{ version: checkedRelease.targetVersion }}`}
                      disabled={disabled}
                      loading={pending === "server" || running}
                      onPress={requestServerUpdate}
                    />
                  ) : null}
                </SettingsSection>
                {agent === null && connected && capabilities?.sandboxWorkspaces ? (
                  <MachinesSection environmentId={environmentId} />
                ) : null}
                <SettingsSection title={agent ? gt`Harnesses` : gt`Providers`}>
                  <SettingsActionRow
                    icon="arrow.clockwise"
                    label={agent ? gt`Refresh harnesses` : gt`Refresh providers`}
                    disabled={busy || !canRead}
                    loading={pending === "refresh"}
                    onPress={() => {
                      if (busy || !canRead) return;
                      void run("refresh", async () => {
                        if (agent) {
                          const refreshed = await refreshAgentCatalog({ environmentId });
                          if (AsyncResult.isFailure(refreshed)) {
                            throw squashAtomCommandFailure(refreshed);
                          }
                          return;
                        }
                        if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
                          return;
                        const result = await refreshProviders({
                          environmentId,
                          input: { refreshModels: true, reloadSecrets: true },
                        });
                        if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
                        setNotice(gt`Provider status refreshed.`);
                      });
                    }}
                  />
                  {(agent
                    ? harnessRows.map((row) => row.provider)
                    : (config?.providers ?? []).filter((provider) => provider.enabled)
                  ).map((provider) => (
                    <View key={provider.instanceId}>
                      <View className="gap-1 p-4">
                        <View className="flex-row items-center gap-2">
                          <ProviderIcon provider={providerIconDriverKind(provider)} size={18} />
                          <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground">
                            {provider.displayName ?? provider.driver}
                          </Text>
                        </View>
                        <Text className="text-sm text-foreground-muted">
                          {agent
                            ? modelCountText(provider.instanceId)
                            : provider.versionAdvisory?.latestVersion
                              ? gt`${{
                                  version: provider.installed
                                    ? (provider.version ?? gt`Version unknown`)
                                    : gt`Not installed`,
                                }} · Latest ${{ latest: provider.versionAdvisory.latestVersion }}`
                              : provider.installed
                                ? (provider.version ?? gt`Version unknown`)
                                : gt`Not installed`}
                        </Text>
                        {provider.updateState && provider.updateState.status !== "idle" ? (
                          <Text
                            selectable
                            className={
                              provider.updateState.status === "failed"
                                ? "text-sm text-danger-foreground"
                                : "text-sm text-foreground-muted"
                            }
                          >
                            {provider.updateState.message ??
                              {
                                queued: gt`Update queued`,
                                running: gt`Update running`,
                                succeeded: gt`Update succeeded`,
                                failed: gt`Update failed`,
                                unchanged: gt`Update unchanged`,
                              }[provider.updateState.status]}
                          </Text>
                        ) : null}
                        {provider.compatibilityAdvisory?.message ? (
                          <Text selectable className="text-sm text-foreground-muted">
                            {provider.compatibilityAdvisory.message}
                          </Text>
                        ) : null}
                        {provider.unavailableReason || provider.message ? (
                          <Text selectable className="text-sm text-foreground-muted">
                            {provider.unavailableReason ?? provider.message}
                          </Text>
                        ) : null}
                        {provider.versionAdvisory?.status === "behind_latest" &&
                        !provider.versionAdvisory.canUpdate ? (
                          <Text className="text-sm text-foreground-muted">
                            <T>Update this provider on the server.</T>
                          </Text>
                        ) : null}
                      </View>
                      {(agent === null || agent.role === "owner") &&
                      canUpdateEnvironmentProvider(provider) ? (
                        <SettingsActionRow
                          icon="arrow.up.circle"
                          label={gt`Update ${{ provider: provider.displayName ?? provider.driver }}`}
                          disabled={
                            providerUpdateBlocked ||
                            updatingProviders.has(provider.instanceId) ||
                            !canManageProviders
                          }
                          loading={updatingProviders.has(provider.instanceId)}
                          onPress={() => requestProviderUpdate(provider)}
                        />
                      ) : null}
                    </View>
                  ))}
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
