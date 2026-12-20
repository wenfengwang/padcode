import { T } from "gt-react";
import { Button } from "./ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { Spinner } from "./ui/spinner";
import { isElectron } from "../env";
import type { PaddockThreadOpening } from "../state/paddockThread";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

export function OpeningThreadState({ opening }: { readonly opening: PaddockThreadOpening }) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border" />
        <Empty className="flex-1">
          {opening.failed ? (
            <>
              <EmptyHeader>
                <EmptyTitle>
                  <T>Connection failed</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>The session opens once it connects.</T>
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={opening.retry}>
                  <T>Retry</T>
                </Button>
              </EmptyContent>
            </>
          ) : (
            <EmptyHeader>
              <EmptyMedia>
                <Spinner size="lg" tone="muted" />
              </EmptyMedia>
              <EmptyTitle>
                <T>Opening session…</T>
              </EmptyTitle>
            </EmptyHeader>
          )}
        </Empty>
      </div>
    </SidebarInset>
  );
}
