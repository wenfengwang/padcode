import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { signInWithPaddock } from "../../padcodeApi";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

export function SignInRequiredSurface({
  errorMessage,
}: {
  readonly errorMessage?: string | undefined;
}) {
  const gt = useGT();
  const [signInError, setSignInError] = useState<string | null>(null);
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Sign in required`}
        description={
          signInError ??
          errorMessage ??
          gt`This browser is not signed in. Reload the app to sign in.`
        }
      />
      <div className="mt-6 flex flex-wrap gap-2">
        <Button
          onClick={() => {
            setSignInError(null);
            signInWithPaddock().catch((cause: unknown) =>
              setSignInError(cause instanceof Error ? cause.message : String(cause)),
            );
          }}
          size="sm"
        >
          <T>Sign in with Paddock</T>
        </Button>
        <Button onClick={() => window.location.reload()} size="sm" variant="outline">
          <T>Reload app</T>
        </Button>
        <Button size="sm" variant="outline" render={<Link to="/join" />}>{gt`Join server`}</Button>
      </div>
    </StandalonePage>
  );
}
