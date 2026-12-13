import type { Locale, UpdateMeBody, User } from "@stt/shared";
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import * as api from "../api.ts";
import { applyLocale } from "../i18n.ts";
import { useOfflineStore } from "./offline.ts";

const initialSavingTrackerSettings = { showGaps: false, recentTasksLimit: false };

export const useSessionStore = defineStore("session", () => {
  const user = ref<User | null>(null);
  const unverified = ref(false);
  const devSignInPending = ref(false);
  const savingTrackerSettings = ref({ ...initialSavingTrackerSettings });
  const recentTasksLimitError = ref(false);
  let loading: Promise<void> | undefined;

  const isGuest = computed(() => user.value === null && !unverified.value);

  function ensureLoaded(): Promise<void> {
    loading ??= loadCurrentUser();
    return loading;
  }

  async function loadCurrentUser(): Promise<void> {
    const offline = useOfflineStore();
    try {
      const current = await api.fetchCurrentUser();
      if (current === null) {
        if (user.value !== null || offline.ownerUserId !== null) {
          offline.pauseForUnauthorized();
        }
        signedIn(null);
      } else {
        signedIn(current);
        await offline.activateUser(current);
      }
      unverified.value = false;
    } catch (error) {
      if (!(error instanceof api.NetworkError)) return signedIn(null);
      const restored = await offline.restoreOfflineUser();
      if (restored !== null) {
        user.value = restored;
        applyLocale(restored.locale);
      }
      unverified.value = true;
      loading = undefined;
    }
  }

  async function signInAsTestUser(navigate: () => Promise<unknown>): Promise<void> {
    devSignInPending.value = true;
    try {
      const signed = await api.devLogin();
      signedIn(signed);
      await useOfflineStore().activateUser(signed);
      await navigate();
    } finally {
      devSignInPending.value = false;
    }
  }

  async function signOut(): Promise<void> {
    await api.logout();
    await useOfflineStore().hideOnLogout();
    signedIn(null);
  }

  async function deleteAccount(): Promise<void> {
    const userId = user.value?.id ?? null;
    await api.deleteAccount();
    if (userId !== null) await useOfflineStore().clearOnDeleteAccount(userId);
    signedIn(null);
  }

  async function changeLocale(locale: Locale): Promise<void> {
    applyLocale(locale);
    await saveProfile({ locale });
  }

  async function changeReminderThreshold(reminderThresholdMin: number): Promise<void> {
    await saveProfile({ reminderThresholdMin });
  }

  async function changeTrackerSetting<Key extends keyof typeof initialSavingTrackerSettings>(
    key: Key,
    value: User[Key],
  ): Promise<void> {
    const profile = user.value;
    const saving = savingTrackerSettings.value;
    if (profile === null || saving[key] || profile[key] === value) return;
    if (key === "recentTasksLimit") recentTasksLimitError.value = false;
    saving[key] = true;
    user.value = { ...profile, [key]: value };
    try {
      await api.updateMe({ [key]: value });
    } catch (error) {
      if (saving === savingTrackerSettings.value && user.value?.id === profile.id) {
        user.value = { ...user.value, [key]: profile[key] };
        if (key === "recentTasksLimit") {
          recentTasksLimitError.value = !(error instanceof api.NetworkError);
        }
      }
      if (key === "showGaps") throw error;
    } finally {
      saving[key] = false;
    }
  }

  async function refreshTrackerSettings(): Promise<void> {
    const profile = user.value;
    if (
      profile === null ||
      savingTrackerSettings.value.showGaps ||
      savingTrackerSettings.value.recentTasksLimit
    )
      return;
    const fresh = await api.fetchCurrentUser();
    if (fresh === null) {
      useOfflineStore().pauseForUnauthorized();
      signedIn(null);
      return;
    }
    if (user.value !== profile || fresh.id !== profile.id) return;
    const { showGaps, recentTasksLimit } = fresh;
    if (showGaps !== profile.showGaps || recentTasksLimit !== profile.recentTasksLimit) {
      user.value = { ...profile, showGaps, recentTasksLimit };
      useOfflineStore().updateUserProfile(user.value);
    }
  }

  function signedIn(signedInUser: User | null): void {
    if (user.value?.id !== signedInUser?.id) {
      savingTrackerSettings.value = { ...initialSavingTrackerSettings };
      recentTasksLimitError.value = false;
    }
    user.value = signedInUser;
    if (signedInUser === null) return;
    applyLocale(signedInUser.locale);
    syncTimezone(signedInUser).catch(() => undefined);
  }

  async function syncTimezone({ timezone }: User): Promise<void> {
    const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (browserTimezone !== timezone) await saveProfile({ timezone: browserTimezone });
  }

  async function saveProfile(changes: UpdateMeBody): Promise<void> {
    if (user.value !== null) {
      user.value = { ...user.value, ...changes };
      useOfflineStore().updateUserProfile(user.value);
    }
    await api.updateMe(changes);
  }

  return {
    user,
    unverified,
    isGuest,
    devSignInPending,
    savingTrackerSettings,
    recentTasksLimitError,
    ensureLoaded,
    signInAsTestUser,
    signOut,
    deleteAccount,
    changeLocale,
    changeReminderThreshold,
    changeTrackerSetting,
    refreshTrackerSettings,
  };
});
