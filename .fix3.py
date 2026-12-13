def edit(p, pairs):
    s=open(p).read()
    for old,new in pairs:
        assert s.count(old)==1, (p, old[:70], s.count(old))
        s=s.replace(old,new)
    open(p,"w").write(s)
s=open("apps/web/src/providerModels.ts").read()
if s.count("DEFAULT_MODEL,")==1 and s.count("DEFAULT_MODEL ")==0 and s.count("DEFAULT_MODEL\n")==0:
    s=s.replace("  DEFAULT_MODEL,\n","",1)
open("apps/web/src/providerModels.ts","w").write(s)

edit("apps/web/src/components/GitActionsControl.tsx",[
('''import {
  SANDBOX_OFFLINE_LABEL,
  SANDBOX_WAKE_FAILED_LABEL,
} from "@t3tools/client-runtime/state/paddock-sandbox";''','''import {
  SANDBOX_OFFLINE_LABEL,
  sandboxWakeFailureText,
} from "@t3tools/client-runtime/state/paddock-sandbox";'''),
('''          {[
            SANDBOX_WAKE_FAILED_LABEL,
            sandboxWakeFailure.message,
            new Date(sandboxWakeFailure.retryAt).toLocaleTimeString(),
          ]
            .filter(Boolean)
            .join(" · ")}''','''          {sandboxWakeFailureText(sandboxWakeFailure, Date.now())}'''),
])
edit("apps/mobile/src/features/threads/ThreadGitControls.tsx",[
('''import {
  SANDBOX_OFFLINE_LABEL,
  SANDBOX_WAKE_FAILED_LABEL,
} from "@t3tools/client-runtime/state/paddock-sandbox";''','''import {
  SANDBOX_OFFLINE_LABEL,
  type SandboxWakeFailure,
  sandboxWakeFailureText,
} from "@t3tools/client-runtime/state/paddock-sandbox";'''),
('''  offline: boolean,
  wakeFailed: boolean,
): string {
  if (wakeFailed) return SANDBOX_WAKE_FAILED_LABEL;
  if (!gitStatus) {''','''  offline: boolean,
  wakeFailure: SandboxWakeFailure | null,
): string {
  const status = gitStatusText(gitStatus, resolve, offline);
  return wakeFailure === null
    ? status
    : `${status} · ${sandboxWakeFailureText(wakeFailure, Date.now())}`;
}

function gitStatusText(
  gitStatus: VcsStatusResult | null,
  resolve: MessageResolver,
  offline: boolean,
): string {
  if (!gitStatus) {'''),
('''  const sandboxWakeFailed = useSandboxWakeFailure(sandboxEnvironmentId) !== null;''','''  const sandboxWakeFailure = useSandboxWakeFailure(sandboxEnvironmentId);'''),
('''compactMenuStatus(props.gitStatus, messages, sandboxOffline, sandboxWakeFailed)''','''compactMenuStatus(props.gitStatus, messages, sandboxOffline, sandboxWakeFailure)'''),
])
