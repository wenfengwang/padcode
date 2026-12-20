import { deriveProjectIdentity } from "../../projectIdentity";
import { projectIconColorClassName } from "../../projectIconColors";
import { cn } from "../../lib/utils";

export function ServerMark({ name }: { readonly name: string }) {
  const { monogram, color } = deriveProjectIdentity(name);
  return (
    <span
      aria-hidden
      className={cn(
        "inline-grid size-8.5 shrink-0 place-items-center overflow-hidden rounded-lg bg-current/15 text-xs leading-none font-semibold tracking-tight select-none",
        projectIconColorClassName(color),
      )}
    >
      {monogram}
    </span>
  );
}
