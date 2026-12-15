import { SquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { ThreadDetailsControl } from "./ThreadDetailsControl";

export const LINEAGE_TRAILING_UNDER_STOP =
  "group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0";

export function LineageRowStop(props: {
  readonly label: string;
  readonly tooltip: ReactNode;
  readonly stopping: boolean;
  readonly disabled: boolean;
  readonly onStop: () => void;
  readonly beforeToggle?: boolean;
}) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
        props.beforeToggle ? "right-9" : "right-1",
      )}
    >
      <SharedTooltipTrigger
        render={
          <ThreadDetailsControl
            size="icon-xs"
            variant="ghost"
            part="icon"
            tone="destructive"
            aria-label={props.label}
            disabled={props.disabled}
            onClick={props.onStop}
          />
        }
        label={props.tooltip}
        side="left"
      >
        {props.stopping ? (
          <Spinner aria-hidden size="xs" />
        ) : (
          <SquareIcon aria-hidden className="size-3 fill-current" />
        )}
      </SharedTooltipTrigger>
    </div>
  );
}
