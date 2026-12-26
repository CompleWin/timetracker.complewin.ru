<script setup lang="ts">
import { CircleAlert, RefreshCw, WifiOff, type LucideIcon } from "@lucide/vue";
import { computed, watch, watchEffect } from "vue";
import { useI18n } from "vue-i18n";
import { RouterView, useRoute, useRouter } from "vue-router";
import { useAutoRefresh } from "./auto-refresh.ts";
import AppFooter from "./components/AppFooter.vue";
import AppHeader from "./components/AppHeader.vue";
import UnsentChangesDialog from "./components/UnsentChangesDialog.vue";
import AppBanner from "./components/ui/AppBanner.vue";
import AppFormError from "./components/ui/AppFormError.vue";
import { isOnline } from "./connection.ts";
import { useOfflineStore } from "./stores/offline.ts";
import { useSessionStore } from "./stores/session.ts";

type BannerState = {
  icon: LucideIcon;
  text: string;
  actionLabel?: string;
};

const { t } = useI18n();
const route = useRoute();
const session = useSessionStore();
const offline = useOfflineStore();
const router = useRouter();
watch(
  () => session.user?.id,
  (id, previous) => {
    if (previous !== undefined && id === undefined && !route.meta.public) void router.replace("/");
  },
);
useAutoRefresh(session.refreshTrackerSettings);

const onGuestLanding = computed(() => route.meta.landing === true && session.isGuest);

const banner = computed<BannerState | null>(() => {
  if (!isOnline.value) {
    if (offline.hasUnsentChanges) {
      return {
        icon: WifiOff,
        text: t("connection.offlineSaved"),
        actionLabel: offline.failedCount > 0 ? t("connection.viewUnsent") : undefined,
      };
    }
    return { icon: WifiOff, text: t("connection.offline") };
  }
  if (offline.ownerUserId === null) return null;
  if (
    offline.syncing ||
    (offline.pendingCount > 0 && !offline.temporaryError && !offline.failedCount)
  ) {
    return {
      icon: RefreshCw,
      text: t("connection.sending"),
      actionLabel: offline.failedCount > 0 ? t("connection.viewUnsent") : undefined,
    };
  }
  if (offline.temporaryError && offline.pendingCount > 0) {
    return {
      icon: RefreshCw,
      text: t("connection.retry"),
      actionLabel: offline.failedCount > 0 ? t("connection.viewUnsent") : undefined,
    };
  }
  if (offline.failedCount > 0) {
    return {
      icon: CircleAlert,
      text: t("connection.failed"),
      actionLabel: t("connection.viewUnsent"),
    };
  }
  return null;
});

watchEffect(() => {
  if (route.matched.length === 0) return;
  document.title = t(onGuestLanding.value ? "guest.title" : (route.meta.title ?? "app.name"));
});

const mainClasses = computed(() => {
  if (onGuestLanding.value) return "w-full overflow-x-clip";
  const width = route.meta.narrow === true ? "max-w-(--content-narrow)" : "max-w-(--content-max)";
  return ["mx-auto flex w-full flex-col gap-5 px-4 pt-1 pb-8 md:px-8", width];
});
</script>

<template>
  <AppHeader />
  <AppBanner
    v-if="banner"
    :icon="banner.icon"
    :action-label="banner.actionLabel"
    @action="offline.openUnsentDialog"
  >
    {{ banner.text }}
  </AppBanner>
  <main :class="mainClasses">
    <div
      v-if="offline.storageError && session.isGuest"
      :class="onGuestLanding ? 'mx-auto w-full max-w-(--content-max) px-4 pt-3 md:px-8' : undefined"
    >
      <AppFormError dismissible @dismiss="offline.dismissStorageError">
        {{ t("offline.storageError") }}
      </AppFormError>
    </div>
    <RouterView v-if="route.meta.public || !session.isGuest" :key="session.user?.id" />
  </main>
  <AppFooter />
  <UnsentChangesDialog v-if="offline.unsentOpen" @close="offline.closeUnsentDialog" />
</template>
