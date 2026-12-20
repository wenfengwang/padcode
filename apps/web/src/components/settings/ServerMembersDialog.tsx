import {
  serverAccessNotice,
  serverInviteNotice,
  serverRemovalNotice,
  useServerMembers,
} from "@t3tools/client-runtime/padcode-servers";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { padcodeServers } from "../../padcodeApi";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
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
import { Spinner } from "../ui/spinner";

export function ServerMembersDialog({
  agentId,
  label,
  onClose,
}: {
  readonly agentId: string;
  readonly label: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { listing, created, busy, failed, refresh, update } = useServerMembers(
    padcodeServers,
    agentId,
  );
  const [removing, setRemoving] = useState<{ userId: string; name: string } | null>(null);
  const [copy, setCopy] = useState<"copied" | "failed" | null>(null);
  const expiresAt = listing?.inviteExpiresAt;
  const expired = useDeadlinePassed(expiresAt ? Date.parse(expiresAt) : null);
  const active = expiresAt && !expired;
  const disabled = busy || failed;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="wrap-anywhere">{gt`Members of ${{ name: label }}`}</span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm">
            <p>{m(serverAccessNotice)}</p>
            <div className="space-y-3 rounded-xl border border-border p-3">
              <p className="text-muted-foreground">{m(serverInviteNotice)}</p>
              {active ? (
                <p className="text-xs">{gt`Expires ${{ time: new Date(expiresAt).toLocaleString() }}`}</p>
              ) : null}
              {listing ? (
                <div className="flex flex-wrap gap-2">
                  {active && created ? (
                    <Button
                      size="sm"
                      disabled={disabled}
                      onClick={async () => {
                        const ok = await writeTextToClipboard(created.url).catch(() => false);
                        setCopy(ok ? "copied" : "failed");
                      }}
                    >
                      {copy === "copied" ? gt`Copied` : gt`Copy link`}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant={active ? "outline" : "default"}
                    disabled={disabled}
                    onClick={() => {
                      setCopy(null);
                      void update("replace");
                    }}
                  >
                    {active ? gt`Replace link` : gt`Create invitation link`}
                  </Button>
                  {active ? (
                    <Button
                      size="sm"
                      variant="ghost-destructive"
                      disabled={disabled}
                      onClick={() => void update("revoke")}
                    >{gt`Revoke link`}</Button>
                  ) : null}
                </div>
              ) : null}
              {copy === "failed" && created ? <p role="alert">{gt`Could not copy`}</p> : null}
            </div>
            {failed ? (
              <p
                role="alert"
                className="text-destructive"
              >{gt`Could not update members. Refresh and try again.`}</p>
            ) : null}
            {listing?.members.length === 0 ? (
              <p className="text-muted-foreground">{gt`No other members yet`}</p>
            ) : null}
            <ul className="divide-y divide-border">
              {listing?.members.map(({ name, userId }) => (
                <li key={userId} className="flex items-center justify-between gap-2 py-2">
                  <span className="min-w-0 wrap-anywhere">{name || userId}</span>
                  <Button
                    size="sm"
                    variant="ghost-destructive"
                    disabled={disabled}
                    onClick={() => setRemoving({ userId, name: name || userId })}
                  >{gt`Remove`}</Button>
                </li>
              ))}
            </ul>
            {removing ? (
              <AlertDialog open onOpenChange={(open) => !open && setRemoving(null)}>
                <AlertDialogPopup>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{gt`Remove ${{ name: removing.name }}?`}</AlertDialogTitle>
                    <AlertDialogDescription>{m(serverRemovalNotice)}</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogClose
                      render={<Button variant="outline" />}
                    >{gt`Cancel`}</AlertDialogClose>
                    <Button
                      variant="destructive"
                      onClick={() => {
                        void update({ remove: removing.userId });
                        setRemoving(null);
                      }}
                    >{gt`Remove member`}</Button>
                  </AlertDialogFooter>
                </AlertDialogPopup>
              </AlertDialog>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={refresh}>
            {busy ? <Spinner size="sm" /> : null}
            {gt`Refresh`}
          </Button>
          <DialogClose render={<Button />}>{gt`Done`}</DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
