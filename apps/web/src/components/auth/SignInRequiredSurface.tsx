import { T, useGT } from "gt-react";

import { padcodeApiUrl } from "../../padcodeApi";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

export function SignInRequiredSurface({
  errorMessage,
}: {
  readonly errorMessage?: string | undefined;
}) {
  const gt = useGT();
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Sign in required`}
        description={errorMessage ?? gt`This browser is not signed in. Reload the app to sign in.`}
      />
      <div className="mt-6 flex flex-wrap gap-2">
        <Button
          onClick={() => window.location.assign(padcodeApiUrl("/auth/paddock/start"))}
          size="sm"
        >
          <T>Sign in with Paddock</T>
        </Button>
        <Button onClick={() => window.location.reload()} size="sm" variant="outline">
          <T>Reload app</T>
        </Button>
      </div>
    </StandalonePage>
  );
}
