import type { RegisterPushDevice } from "@t3tools/padcode-api/contract/push";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { AppState, Platform } from "react-native";

import { registerPushDevice, unregisterPushDevice } from "../../padcodeApi";
import { appAtomRegistry } from "../../state/atom-registry";
import { padcodeUserIdAtom } from "../../state/padcodeAuthState";
import { supportsAgentAwarenessPush } from "./capabilities";

const RELEASE_WAIT_MS = 5_000;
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

export function refreshPushRegistration(): Promise<void> {
  return enqueue();
}

export async function releasePushDevice(): Promise<void> {
  userId = null;
  generation += 1;
  await Promise.race([queue, new Promise((resolve) => setTimeout(resolve, RELEASE_WAIT_MS))]);
  const deviceId = await SecureStore.getItemAsync(DEVICE_KEY, KEYCHAIN).catch(() => null);
  setStatus("unknown");
  if (deviceId === null) return;
  await unregisterPushDevice(deviceId).then(
    () => SecureStore.deleteItemAsync(DEVICE_KEY, KEYCHAIN).catch(() => {}),
    () => {},
  );
}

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
