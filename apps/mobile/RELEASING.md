# Releasing Padcode mobile

EAS Build signs the iOS app and EAS Submit uploads it to App Store Connect. Choose internal
TestFlight testing or distribution to the existing `External` group. External builds may need
TestFlight Beta App Review. Neither path submits the app for an App Store release. Android ships
as an APK that testers install directly, never through Google Play. Between builds, both platforms
get OTA updates.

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
| Padcode API           | `https://api.code.paddockai.dev` (`EXPO_PUBLIC_PADCODE_API_URL` in `eas.json`)                  |

The build has no relay, no Clerk sign-in, no T3 Connect and no push notifications. It does get
[OTA updates](#ota-updates). It signs only the App Group, keychain and associated domains
entitlements: no push and no Sign in with Apple. The Legal page in Settings → About is hidden until
a build sets `EXPO_PUBLIC_MARKETING_SITE_URL`. That site must serve `/legal`, `/privacy-policy`,
`/terms-of-service` and `/security-policy`. Each EAS profile sets `EXPO_PUBLIC_PADCODE_API_URL`,
the Padcode API the app calls, and `EXPO_PUBLIC_PADCODE_WEB_URL`, the web app that copied thread
and prompt links open; thread links to that web app open in the app.

Never put T3's values from the root `.env.example` into `.env` or EAS. These are the Clerk key,
`T3CODE_RELAY_URL` and the OTLP token. Setting the relay URL and a Clerk key turns accounts, relay
and push back on.

## Secrets

Keep secrets out of git, GitHub and chat. Store them only in these files on your own machine:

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

2. The EAS project already exists: `@wellswangs-team/padcode`, ID
   `8f1b68f1-678b-47bc-b146-e997047653c2`. `app.config.ts` names it, so you do not need to run
   `eas init`. To build in another Expo account, create a project there with `eas init`. It cannot
   write the ID into the dynamic `app.config.ts`, so it prints the ID. Set `PADCODE_EAS_PROJECT_ID`
   and `PADCODE_EAS_OWNER` in two places: the repository-root `.env` for the CLI, and with
   `eas env:create --environment production` for cloud builds.

   Check the config with `APP_VARIANT=production npx expo config --type public`. It should show
   `owner`, `extra.eas.projectId` and only `dev.paddockai.padcode` IDs.

3. Set up the signing credentials. This is done for `@wellswangs-team/padcode`, except the App
   Group identifier (see the last point). Repeat it only for a new team or project, or when a
   certificate or profile expires:

   ```sh
   eas credentials:configure-build -p ios --profile testflight
   ```

   It needs a terminal, because `eas build --non-interactive` cannot create credentials. With the
   `EXPO_ASC_*` variables from `release.env`, it signs in with the API key and does these:
   - it registers the three bundle IDs and turns on App Groups for them, and Associated Domains
     for the app;
   - it creates the distribution certificate and one App Store provisioning profile for each
     target.

   An API key cannot assign the App Group identifier; only an Apple ID login can. Do it once by
   hand. In developer.apple.com → Certificates, Identifiers & Profiles:
   - under Identifiers → App Groups, add `group.dev.paddockai.padcode`;
   - for each of the three App IDs, open App Groups → Configure and select that group.

   Then run the command above again. It replaces the profiles that the change invalidated. The
   other way is `eas credentials -p ios` signed in with your Apple ID, which assigns the group
   itself.

4. Let EAS Submit use the API key. Run `eas credentials -p ios`, choose "App Store Connect: Manage
   your API Key", then "Use an existing API Key" with the `.p8` file. `--auto-submit` needs this,
   and only the interactive command can set it up.

## OTA updates

Only the `testflight` and `apk` profiles build with OTA updates on: EAS Update channel
`production`, with a `fingerprint` runtime version that hashes the app's native code and config.
An update reaches only installed builds with the same fingerprint.

Turning updates on takes one new build per platform that every tester installs. Builds from
before never check for updates, and no update can change that.

### Plan

Run the plan from `apps/mobile`, on Linux like CI, because fingerprints can differ between
operating systems:

```sh
git fetch --tags
pnpm run release:mobile                    # --platform ios|android|all (default all)
```

It reads only local git tags and this checkout's Expo fingerprints: no EAS credentials, no network
and no changes. Each release build has a tag
`padcode-mobile/<profile>/<appVersion>/<runtimeVersion>`. A platform gets an OTA update when a tag
of its profile has the current fingerprint, and a new build when none has. T3 Code's
`mobile-*-build/*` tags do not count. `--ios-review` plans a new iOS build even when an update
would be compatible.

The Mobile Release Plan workflow shows the same plan in its run summary after each push to `main`
that can change the app, or when run by hand. It reads the tags on GitHub, has no secrets and
never publishes; merging releases nothing.

### Publish

Publish only after an explicit go for that release, from a clean Linux checkout of the current
`origin/main`, with the release environment from [Secrets](#secrets) loaded. `--what-to-test` is
needed only when the plan has a new iOS build.

```sh
pnpm run release:mobile --publish --what-to-test /path/to/notes.txt
```

- **OTA update:** goes to channel `production`. Installed apps download it and apply it when they
  are safely in the background or at their next launch, never by interrupting the foreground.
- **New iOS build:** uses the `testflight` profile and the [External testing](#external-testing)
  path, including Beta App Review when Apple requires it. Testers install it from TestFlight.
- **New Android build:** uses the `apk` profile and never goes to Google Play. Testers download
  the APK from the link the releaser shares and install it over the app they have.

When the fingerprint changed, testers get nothing new until they install the new build. They keep
the last update made for the build they have; later updates reach only the new build.

If a finished release build has no tag, record the tag instead of building again. Pass the full
EAS build UUID:

```sh
pnpm run release:mobile --platform ios --build-id <EAS build UUID> --publish
```

This only checks that the build is finished and matches the platform, profile, `production`
channel, app, version and runtime version, then records the missing tag. It does not build,
submit or send anything for review, and it is not for adopting internal builds without a go.
Android works the same with `--platform android`. A build without the `production` channel fails
the check, so this cannot turn on updates for older builds.

### iOS review

A matching fingerprint means an update can run on the installed build, not that it may skip
review. Our policy is conservative: on iOS, an OTA update only fixes bugs or makes small changes
that add or change no feature. Anything else ships as a new build with `--ios-review`, so it goes
through Beta App Review, even when an update would be compatible. See App Review Guidelines
[2.5.2](https://developer.apple.com/app-store/review/guidelines/#2.5.2) and
[2.2](https://developer.apple.com/app-store/review/guidelines/#2.2).

## Build and submit

`release:mobile --publish` takes the External testing path below for a new iOS build and records
its tag. Use these commands directly to resume a distribution or for an internal-only build; a
build started here has no tag, so the plan does not count it.

Run these commands from `apps/mobile` with the release environment loaded:

```sh
source ~/.config/padcode/release.env
```

### External testing

For a **new** external release, supply the en-US What to Test notes as a UTF-8 text file:

```sh
pnpm run testflight:external --what-to-test /path/to/notes.txt
```

This starts one EAS build with the `testflight` profile and auto-submit. It needs the EAS Submit
credentials configured above, plus the local `EXPO_ASC_*` settings for Apple's API. The command
waits for Apple to process that exact version and build, sets the notes and automatic notification,
links the existing `External` group and submits Beta App Review only if needed. It does not create a
group or change its public link. Approval is separate from submission.

For an **already uploaded** build, use both numbers. The first command only checks status. The
second resumes distribution without building or uploading again:

```sh
pnpm run testflight:external --version 0.1.0 --build 15 --dry-run
pnpm run testflight:external --version 0.1.0 --build 15
```

Use the intended version and build instead of the example numbers. Add `--what-to-test` to the
second command if the notes are missing or need updating. If a step times out or conflicts, check
EAS and the read-only status before resuming. Do not start a second build to retry distribution.

### Internal testing only

```sh
eas build -p ios --profile testflight --auto-submit
```

- The `testflight` profile builds a store-signed Release build on `macos-tahoe-26.6-xcode-27.1`.
  Apple requires Xcode 26 or newer for uploads. EAS raises the build number on every build.
- `--auto-submit` uploads the build to App Store Connect app `6843189542` when it finishes.
- After the credentials exist, add `--non-interactive` to run it with no prompts.
- To upload a finished build again, run `eas submit -p ios --profile testflight --id <build id>`.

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

## Sign in with Paddock

The app signs in with Paddock the same way the web does. The Padcode API runs the Paddock sign-in,
and the app receives its session through an https callback on the API's own host.

1. On a fresh install, Padcode opens on the welcome screen. Tap Sign in with Paddock there, or tap
   Use a different server (or Settings → Servers → Add server) to open the Add server screen. Its
   address starts as `api.code.paddockai.dev`, the host of the build's
   `EXPO_PUBLIC_PADCODE_API_URL`.
2. Tap Sign in with Paddock. A browser sheet opens the API's `/auth/paddock/start` and Paddock's
   sign-in. A person who has not granted Padcode a project yet lands on the Paddock console's grant
   page in the same sheet; after the grant the console returns to the API's
   `/auth/paddock/continue`. After you approve, the API redirects to its
   `https://<host>/auth/app/callback` with a one-time code, and iOS hands that URL to the app's
   sign-in sheet.
3. The app exchanges the code at `/auth/app-token`. The code is bound to a challenge that only
   this app holds. The API answers with a bearer session valid for 7 days. After it ends, sign in
   again from Settings → Servers → Add server.

iOS gives the https callback only to an app whose Associated Domains entitlement has
`webcredentials:<host>` and whose ID the host lists in `/.well-known/apple-app-site-association`.
Another app cannot catch it, unlike a URL scheme. So:

- The app signs in only to the API hosts in `paddockSignInHosts` in `app.config.ts`:
  `api.code.paddockai.dev` and `api.ade.paddockai.dev`. Use Pair with a code for other servers.
- The API serves the association file for the team `2YGR4M5Z3N` builds `dev.paddockai.padcode`,
  `.preview` and `.dev`. iOS reads it through Apple's CDN when the app is installed or updated, so
  deploy the API to both hosts before you install a build. Check it with
  `curl -sI https://api.code.paddockai.dev/.well-known/apple-app-site-association` (200,
  `application/json`, no redirect) and
  `https://app-site-association.cdn-apple.com/a/v1/api.code.paddockai.dev`.
- The Paddock OAuth app needs no change, because Paddock still redirects to the API's own
  `/auth/paddock/callback`.

Pairing with a code is still under Add server → Pair with a code, for T3 servers on your own
network. The Padcode servers refuse pairing.
