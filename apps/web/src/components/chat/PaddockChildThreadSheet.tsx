import { useThread } from "@paddockai/react";
import { useGT } from "gt-react";

import { PaddockChildThreadScope } from "~/state/paddockThread";
import type { ChatFileAttachment } from "~/types";

import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { ReadOnlyThreadTimeline } from "./ReadOnlyThreadTimeline";

const renderNoHtml = () => null;
const renderNoComposer = () => null;

function ChildThreadTitle({ threadId }: { readonly threadId: string }) {
  const gt = useGT();
  const { thread } = useThread(threadId);
  return <SheetTitle>{thread?.description ?? thread?.agentType ?? gt`Subagent`}</SheetTitle>;
}

export function PaddockChildThreadSheet(props: {
  readonly threadId: string | null;
  readonly onClose: () => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (file: ChatFileAttachment) => void;
}) {
  return (
    <Sheet
      open={props.threadId !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <SheetPopup side="right" className="max-w-2xl">
        {props.threadId === null ? null : (
          <>
            <SheetHeader>
              <ChildThreadTitle threadId={props.threadId} />
            </SheetHeader>
            <div className="flex min-h-0 flex-1 flex-col" data-testid="paddock-child-thread">
              <PaddockChildThreadScope threadId={props.threadId}>
                <ReadOnlyThreadTimeline
                  threadKey={`child-${props.threadId}`}
                  onImageExpand={props.onImageExpand}
                  onFileOpen={props.onFileOpen}
                  renderHtmlRender={renderNoHtml}
                >
                  {renderNoComposer}
                </ReadOnlyThreadTimeline>
              </PaddockChildThreadScope>
            </div>
          </>
        )}
      </SheetPopup>
    </Sheet>
  );
}
