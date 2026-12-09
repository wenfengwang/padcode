import type { RegisterPushDevice } from "@t3tools/padcode-api/contract/push";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { AppState, Platform } from "react-native";

import { registerPushDevice, unregisterPushDevice } from "../../padcodeApi";
import { appAtomRegistry } from "../../state/atom-registry";
import { padcodeUserIdAtom } from "../../state/padcodeAuthState";
import { supportsAgentAwarenessPush } from "./capabilities";

const DEVICE_KEY = "padcode.push-device";
const KEYCHAIN = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY } as const;
const LABEL_MAX_LENGTH = 128;

export type PushRegistrationStatus = "unknown" | "pending" | "registered" | "failed";

let status: PushRegistrationStatus = "unknown";
const statusListeners = new Set<() => void>();
let userId: string | null = null;
let generation = 0;
let queue: Promise<void> = Promise.resolve();

function setStatus(next: PushRegistrationStatus): void {
  if (status === next) return;
  status = next;
  for (const listener of statusListeners) listener();
}

export function getPushRegistrationStatus(): PushRegistrationStatus {
  return status;
}

export function subscribePushRegistrationStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

function label(value: string | null | undefined): string | null {
  const trimmed = value?.trim().slice(0, LABEL_MAX_LENGTH).trim();
  return trimmed ? trimmed : null;
}

/** The `POST /push/devices` body for this build and its native push token, or null off iOS/Android. */
export function pushDeviceRegistration(token: string): RegisterPushDevice | null {
  const deviceName = label(Constants.deviceName);
  const appVersion = label(Constants.expoConfig?.version);
  if (Platform.OS === "ios") {
    const appId = Constants.expoConfig?.ios?.bundleIdentifier;
    if (!appId) return null;
    return {
      platform: "ios",
      token,
      appId,
      environment:
        Constants.expoConfig?.extra?.appVariant === "development" ? "sandbox" : "production",
      deviceName,
      appVersion,
    };
  }
  if (Platform.OS === "android") {
    const appId = Constants.expoConfig?.android?.package;
    if (!appId) return null;
    return { platform: "android", token, appId, deviceName, appVersion };
  }
  return null;
}

async function nativePushToken(): Promise<string | null> {
  const token = await Notifications.getDevicePushTokenAsync();
  return token.type === Platform.OS && typeof token.data === "string" && token.data.trim() !== ""
    ? token.data.trim()
    : null;
}

async function register(current: number, observedToken: string | undefined): Promise<void> {
  const owner = userId;
  if (owner === null || current !== generation || !supportsAgentAwarenessPush()) return;
  const permissions = await Notifications.getPermissionsAsync();
  if (!permissions.granted) {
    if (current === generation) setStatus("unknown");
    return;
  }
  const token = observedToken ?? (await nativePushToken());
  const body = token === null ? null : pushDeviceRegistration(token);
  if (body === null || current !== generation) return;
  if (status !== "registered") setStatus("pending");
  const device = await registerPushDevice(body);
  await SecureStore.setItemAsync(DEVICE_KEY, device.id, KEYCHAIN);
  if (current === generation) setStatus("registered");
}

function enqueue(observedToken?: string): Promise<void> {
  const current = generation;
  queue = queue.then(() =>
    register(current, observedToken).catch(() => {
      if (current === generation) setStatus("failed");
    }),
  );
  return queue;
}

/** Registers this device's push token for the signed-in user again (after a permission grant). */
export function refreshPushRegistration(): Promise<void> {
  return enqueue();
}

/**
 * Removes this device from the signed-in user's push devices (`DELETE /push/devices/:id`). Call
 * before the app token is cleared: the request needs it.
 */
export async function releasePushDevice(): Promise<void> {
  generation += 1;
  await queue;
  const deviceId = await SecureStore.getItemAsync(DEVICE_KEY, KEYCHAIN).catch(() => null);
  await SecureStore.deleteItemAsync(DEVICE_KEY, KEYCHAIN).catch(() => {});
  setStatus("unknown");
  if (deviceId !== null) await unregisterPushDevice(deviceId).catch(() => {});
}

/**
 * App-lifetime: registers the device with the Padcode API (`POST /push/devices`) whenever a user
 * signs in, the native push token rotates, or the app returns to the foreground unregistered.
 */
export function installPushRegistration(): () => void {
  const unsubscribeUser = appAtomRegistry.subscribe(
    padcodeUserIdAtom,
    (next) => {
      if (next === userId) return;
      userId = next;
      generation += 1;
      setStatus("unknown");
      if (next !== null) void enqueue();
    },
    { immediate: true },
  );
  const tokenSubscription = Notifications.addPushTokenListener((token) => {
    if (userId === null || token.type !== Platform.OS || typeof token.data !== "string") return;
    if (token.data.trim() !== "") void enqueue(token.data.trim());
  });
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state === "active" && userId !== null && status !== "registered") void enqueue();
  });
  return () => {
    unsubscribeUser();
    tokenSubscription.remove();
    appStateSubscription.remove();
    userId = null;
    generation += 1;
  };
}
