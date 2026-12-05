# Releasing Padcode to TestFlight

This build goes to TestFlight internal testing only. It needs no App Store review. Expo's cloud
builds (EAS Build) compile and sign it, and EAS Submit uploads it to App Store Connect, so you do
not need a Mac.

## What this build is

| Item                  | Value                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------- |
| Name on the device    | Padcode                                                                                         |
| App Store Connect app | "Padcode App", Apple ID `6843189542` (`submit.testflight.ios.ascAppId` in `eas.json`)           |
| Apple team            | `2YGR4M5Z3N`, a personal account (`ios.appleTeamId`; set `PADCODE_APPLE_TEAM_ID` to override)   |
| App bundle ID         | `dev.paddockai.padcode`                                                                         |
| Extensions            | `dev.paddockai.padcode.widgets` (widgets), `dev.paddockai.padcode.sharing` (share extension)    |
| App Group             | `group.dev.paddockai.padcode`                                                                   |
| URL scheme            | `padcode`                                                                                       |
| Version               | `0.1.0` (set `T3CODE_MOBILE_VERSION` to change it). EAS raises the build number on every build. |
| Server                | Any Padcode server you pair with, such as `https://ade.paddockai.dev`                           |

The build has no relay, no Clerk sign-in, no T3 Connect, no push notifications and no OTA updates.
It signs only the App Group and keychain entitlements: no push, no Sign in with Apple and no
associated domains. The Legal page in Settings → About is hidden until a build sets
`EXPO_PUBLIC_MARKETING_SITE_URL`. That site must serve `/legal`, `/privacy-policy`,
`/terms-of-service` and `/security-policy`.

Never put T3's values from the root `.env.example` into `.env` or EAS. These are the Clerk key,
`T3CODE_RELAY_URL` and the OTLP token. Setting the relay URL and a Clerk key turns accounts, relay
and push back on.

## Secrets

Keep secrets out of git and out of chat. Store them only in these files on your own machine:

| Secret                    | Where                                                                             |
| ------------------------- | --------------------------------------------------------------------------------- |
| Expo access token         | `~/.config/padcode/release.env` as `export EXPO_TOKEN=...`, mode `600`            |
| App Store Connect API key | `~/.config/padcode/AuthKey_<KEY_ID>.p8`, mode `600`. The directory is mode `700`. |
| Key ID, Issuer ID         | `~/.config/padcode/release.env`                                                   |

Create the files like this:

```sh
mkdir -p ~/.config/padcode && chmod 700 ~/.config/padcode
mv ~/Downloads/AuthKey_<KEY_ID>.p8 ~/.config/padcode/ && chmod 600 ~/.config/padcode/AuthKey_<KEY_ID>.p8
cat > ~/.config/padcode/release.env <<'EOF'
export EXPO_TOKEN=<expo access token>
export EXPO_ASC_API_KEY_PATH=$HOME/.config/padcode/AuthKey_<KEY_ID>.p8
export EXPO_ASC_KEY_ID=<KEY_ID>
export EXPO_ASC_ISSUER_ID=<issuer id>
export EXPO_APPLE_TEAM_ID=2YGR4M5Z3N
export EXPO_APPLE_TEAM_TYPE=INDIVIDUAL
EOF
chmod 600 ~/.config/padcode/release.env
```

- **Expo access token:** on expo.dev, open Account settings → Access tokens → Create token.
- **App Store Connect API key:** in App Store Connect, open Users and Access → Integrations → App
  Store Connect API → Team Keys and generate a key with the Admin role. Admin lets EAS manage
  certificates and profiles; App Manager is enough for uploads only. Apple lets you download the
  `.p8` file once. The Issuer ID is shown above the key list.

Load the file in each shell you release from: `source ~/.config/padcode/release.env`.

## One-time setup

Run everything from `apps/mobile`, after `pnpm install` at the repository root.

1. Install the EAS CLI and sign in to your Expo account:

   ```sh
   npm install -g eas-cli   # 18.4 or newer
   eas login                # or: source ~/.config/padcode/release.env (EXPO_TOKEN)
   ```

2. Create the EAS project:

   ```sh
   eas init
   ```

   This creates the project `padcode` under your account. `app.config.ts` is dynamic, so `eas init`
   cannot write the project into it. It prints the project ID instead. Put the ID and your account
   name in two places:
   - the repository-root `.env`, which is gitignored and used by the CLI on your machine:

     ```sh
     PADCODE_EAS_PROJECT_ID=<project id>
     PADCODE_EAS_OWNER=<expo account>
     ```

   - EAS environment variables, which cloud builds use:

     ```sh
     eas env:create --environment production --name PADCODE_EAS_PROJECT_ID --value <project id> --visibility plaintext
     eas env:create --environment production --name PADCODE_EAS_OWNER --value <expo account> --visibility plaintext
     ```

   Check the result with `APP_VARIANT=production npx expo config --type public`. It should show
   `owner`, `extra.eas.projectId`, `updates.enabled: false` and only `dev.paddockai.padcode` IDs.

3. Set up the signing credentials:

   ```sh
   eas credentials -p ios
   ```

   Pick the `testflight` build profile and sign in with your Apple ID when asked. Let EAS do these:
   - register the three bundle IDs and the App Group;
   - create the distribution certificate and one App Store provisioning profile for each target.

   Then choose "App Store Connect: Manage your API Key" and add the `.p8` key from above, so
   submissions run without an Apple ID login.

## Build and submit

```sh
source ~/.config/padcode/release.env
eas build -p ios --profile testflight --auto-submit
```

- The `testflight` profile builds a store-signed Release build on `macos-tahoe-26.6-xcode-27.1`.
  Apple requires Xcode 26 or newer for uploads. EAS raises the build number on every build.
- `--auto-submit` uploads the build to App Store Connect app `6843189542` when it finishes.
- After the credentials exist, add `--non-interactive` to run it with no prompts.

App Store Connect processes a build for 5 to 30 minutes before TestFlight can use it. The app
declares that it uses no non-exempt encryption, so Apple asks no export compliance question.
TestFlight builds expire after 90 days.

## Add yourself as an internal tester

1. In App Store Connect, open Apps → Padcode App → TestFlight.
2. Under Internal Testing, click "+" and create a group, for example "Owner". Turn on automatic
   distribution.
3. Add yourself to the group. The account holder is already an App Store Connect user.
4. On the iPhone, install TestFlight from the App Store. Accept the email invitation, or open
   TestFlight while signed in with the same Apple ID. Then install Padcode.

## Pair with ade.paddockai.dev

The app pairs the same way the web does. It exchanges a one-time pairing token at `/oauth/token`,
then uses HTTP and `/ws` on the server.

1. Open https://ade.paddockai.dev in a browser that is already paired.
2. Open Settings → Sharing & access and create a pairing link. The page shows a link, a code and
   a QR code. The token works once and expires after a few minutes.
3. In Padcode, tap Add environment. Then do one of these:
   - scan the QR code;
   - enter `https://ade.paddockai.dev` as the host and the pairing code.

If no browser is paired yet, each container start prints a one-time pairing URL. Read it with
`deploy/staging.sh pairing-url`.
