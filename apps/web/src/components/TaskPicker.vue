<script setup lang="ts">
import {
  ArrowDown,
  ArrowUp,
  ExternalLink,
  FolderPlus,
  ListPlus,
  Plus,
  Search,
  Star,
} from "@lucide/vue";
import {
  DEFAULT_RECENT_TASKS_LIMIT,
  type Project,
  type SessionWithTask,
  type Task,
} from "@stt/shared";
import { computed, nextTick, ref, shallowRef, useId, useTemplateRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { isOnline } from "../connection.ts";
import { useSessionStore } from "../stores/session.ts";
import {
  canCreate,
  createTarget,
  foundTasks,
  isSearching,
  parseSearch,
  pinnedTasks,
  projectBranches,
  recentTasks,
} from "../task-picker.ts";
import PickerBranch from "./PickerBranch.vue";
import PickerPanel from "./PickerPanel.vue";
import PickerTaskMenu, { type TaskMenuAction, type TaskMenuAnchor } from "./PickerTaskMenu.vue";
import PickerTaskRow from "./PickerTaskRow.vue";
import AppButton from "./ui/AppButton.vue";
import AppKbd from "./ui/AppKbd.vue";
import AppMenu, { type MenuItem } from "./ui/AppMenu.vue";
import AppSectionLabel from "./ui/AppSectionLabel.vue";

export type NewTaskRequest = { title: string; projectId: string | null };

type PickerEntry = { key: string; task: Task | null };
type TaskMenu = { taskId: string; anchor: TaskMenuAnchor; trigger: HTMLElement };

const CREATE_KEY = "create";

const props = withDefaults(
  defineProps<{
    tasks: Task[];
    projects: Project[];
    running?: Map<string, SessionWithTask>;
    todaySec: Map<string, number>;
    now?: number;
    canAddFromNotion?: boolean;
    listHeight?: number | null;
    sessionField?: HTMLElement | null;
  }>(),
  {
    running: undefined,
    now: undefined,
    canAddFromNotion: false,
    listHeight: null,
    sessionField: undefined,
  },
);
const emit = defineEmits<{
  start: [task: Task];
  select: [task: Task];
  create: [request: NewTaskRequest];
  pin: [task: Task];
  newTask: [];
  newProject: [];
  editProject: [project: Project];
  archiveProject: [project: Project];
  editTask: [task: Task];
  deleteTask: [task: Task];
  archiveTask: [task: Task];
  addFromNotion: [];
  close: [];
}>();

const { t } = useI18n();
const session = useSessionStore();
const query = ref("");
const highlightedIndex = ref(0);
const taskMenu = shallowRef<TaskMenu | null>(null);
const searchField = useTemplateRef("searchField");
const listWrapper = useTemplateRef("listWrapper");
const list = useTemplateRef("list");
const recentLabelId = useId();
const treeLabelId = useId();
const foundLabelId = useId();
const createCaptionId = useId();

const selectionOnly = computed(() => props.sessionField !== undefined);
const branches = computed(() => projectBranches(props.projects, props.tasks));
const expandedBranches = ref(new Set<string>());
const projectsById = computed(
  () => new Map(props.projects.map((project) => [project.id, project])),
);
const searching = computed(() => isSearching(query.value));
const search = computed(() => parseSearch(query.value));
const pinned = computed(() => pinnedTasks(props.tasks));
const recent = computed(() =>
  recentTasks(props.tasks, session.user?.recentTasksLimit ?? DEFAULT_RECENT_TASKS_LIMIT),
);
const found = computed(() => foundTasks(props.tasks, props.projects, search.value));
const showCreate = computed(
  () => !selectionOnly.value && isOnline.value && canCreate(search.value, found.value),
);
const target = computed(() => createTarget(props.projects, search.value));
const runningByTask = computed(() => (selectionOnly.value ? undefined : props.running));

const listStyle = computed(() =>
  props.listHeight === null ? undefined : { maxHeight: `${props.listHeight}px` },
);

const createCaption = computed(() => {
  const current = target.value;
  if (current.kind === "project") return current.project.name;
  return t(current.kind === "noSuchProject" ? "picker.noSuchProject" : "picker.withoutProject");
});

const entries = computed<PickerEntry[]>(() => {
  if (searching.value) {
    const createEntry = showCreate.value ? [{ key: CREATE_KEY, task: null }] : [];
    return [...found.value.map((task) => ({ key: `found:${task.id}`, task })), ...createEntry];
  }
  const treeEntries = branches.value
    .filter((branch) => expandedBranches.value.has(branch.key))
    .flatMap((branch) => branch.tasks.map((task) => ({ key: `tree:${task.id}`, task })));
  return [...recent.value.map((task) => ({ key: `recent:${task.id}`, task })), ...treeEntries];
});

const highlightedKey = computed(() => entries.value[highlightedIndex.value]?.key);
const menuTask = computed(() => props.tasks.find(({ id }) => id === taskMenu.value?.taskId));

const createItems = computed<MenuItem[]>(() => [
  { label: t("tasks.new"), icon: ListPlus, select: () => emit("newTask") },
  { label: t("projects.new"), icon: FolderPlus, select: () => emit("newProject") },
]);

watch(query, async () => {
  highlightedIndex.value = 0;
  await nextTick();
  resetListScroll();
});
watch(entries, (current) => {
  if (highlightedIndex.value >= current.length) highlightedIndex.value = 0;
});

watch(
  searchField,
  (field) => field?.focus({ preventScroll: field.autofocus || selectionOnly.value }),
  {
    flush: "post",
  },
);

function projectOf(task: Task): Project | null {
  return projectsById.value.get(task.projectId ?? "") ?? null;
}

function toggleBranch(key: string): void {
  if (expandedBranches.value.has(key)) expandedBranches.value.delete(key);
  else expandedBranches.value.add(key);
}

function highlight(key: string): void {
  if (highlightedKey.value === key) return;
  const index = entries.value.findIndex((entry) => entry.key === key);
  if (index !== -1) highlightedIndex.value = index;
}

function choose(task: Task): void {
  if (selectionOnly.value) emit("select", task);
  else if (runningByTask.value?.has(task.id)) emit("close");
  else emit("start", task);
}

function chooseLabel(task: Task): string {
  if (selectionOnly.value) return t("picker.chooseTask", { title: task.title });
  return t(runningByTask.value?.has(task.id) ? "picker.alreadyRunning" : "timers.startTask", {
    title: task.title,
  });
}

watch(isOnline, (online) => {
  if (!online) taskMenu.value = null;
});

function createFromSearch(): void {
  if (!isOnline.value) return;
  const title = search.value.taskText;
  if (title === "") return;
  const current = target.value;
  emit("create", { title, projectId: current.kind === "project" ? current.project.id : null });
}

function activateHighlighted(): void {
  const entry = entries.value[highlightedIndex.value];
  if (entry === undefined) return;
  if (entry.task === null) createFromSearch();
  else choose(entry.task);
}

function highlightedRow(): Element | null {
  return list.value?.querySelector(`[data-entry="${highlightedKey.value}"]`) ?? null;
}

function resetListScroll(): void {
  const scroller = props.listHeight === null ? listWrapper.value : list.value;
  if (!scroller) return;
  scroller.scrollTop = 0;
  const row = highlightedRow();
  if (!row) return;
  const visibleBottom = scroller.getBoundingClientRect().top + scroller.clientHeight;
  scroller.scrollTop = Math.max(0, row.getBoundingClientRect().bottom - visibleBottom);
}

async function moveHighlight(step: number): Promise<void> {
  const last = entries.value.length - 1;
  highlightedIndex.value = Math.min(Math.max(highlightedIndex.value + step, 0), Math.max(last, 0));
  await nextTick();
  highlightedRow()?.scrollIntoView({ block: "nearest" });
}

function onSearchKeydown(event: KeyboardEvent): void {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    void moveHighlight(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter") {
    event.preventDefault();
    if (!selectionOnly.value && (event.ctrlKey || event.metaKey)) createFromSearch();
    else activateHighlighted();
  }
}

function onPanelKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  event.preventDefault();
  emit("close");
}

function openTaskMenu(task: Task, event: MouseEvent, trigger: EventTarget | null): void {
  if (selectionOnly.value || !isOnline.value || !(trigger instanceof HTMLElement)) return;
  event.preventDefault();
  const anchor = { x: event.clientX, y: event.clientY };
  taskMenu.value = { taskId: task.id, anchor, trigger };
}

function onTaskKeydown(task: Task, event: KeyboardEvent): void {
  if (selectionOnly.value || !isOnline.value) return;
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
  const trigger = event.currentTarget;
  if (!(trigger instanceof HTMLElement)) return;
  event.preventDefault();
  const bounds = trigger.getBoundingClientRect();
  const anchor = { x: bounds.left, y: bounds.bottom };
  taskMenu.value = { taskId: task.id, anchor, trigger };
}

function closeTaskMenu(restoreFocus: boolean): void {
  const trigger = taskMenu.value?.trigger;
  taskMenu.value = null;
  if (restoreFocus)
    (trigger?.isConnected ? trigger : searchField.value)?.focus({ preventScroll: true });
}

function selectTaskAction(action: TaskMenuAction): void {
  const task = menuTask.value;
  closeTaskMenu(false);
  searchField.value?.focus({ preventScroll: true });
  if (task === undefined) return;
  switch (action) {
    case "edit":
      emit("editTask", task);
      break;
    case "delete":
      emit("deleteTask", task);
      break;
    case "archive":
      emit("archiveTask", task);
      break;
  }
}
</script>

<template>
  <PickerPanel v-slot="{ mobile }" :session-field @close="emit('close')" @keydown="onPanelKeydown">
    <div class="flex shrink-0 gap-2 px-3 pt-3 pb-2.5 max-md:gap-1">
      <div class="relative min-w-0 flex-1">
        <Search
          :size="17"
          aria-hidden="true"
          class="pointer-events-none absolute inset-y-0 left-4 my-auto text-fg-faint"
        />
        <input
          ref="searchField"
          v-model="query"
          type="text"
          autocomplete="off"
          :aria-label="t('home.search')"
          :autofocus="mobile"
          :placeholder="
            t(mobile || selectionOnly ? 'picker.findPlaceholder' : 'picker.placeholder')
          "
          class="h-12 w-full min-w-0 rounded-full border-2 border-primary bg-transparent pr-4 pl-11 text-input text-ellipsis text-fg placeholder:text-fg-faint"
          @keydown="onSearchKeydown"
        />
      </div>
      <AppMenu
        v-if="!selectionOnly"
        :label="t('form.create')"
        :icon="Plus"
        :items="createItems"
        size="xl"
        tone="outlined"
        :disabled="!isOnline"
      />
      <AppButton
        v-if="mobile"
        variant="quiet-accent"
        size="sm"
        class="max-md:px-2"
        @click="emit('close')"
      >
        {{ t("dialog.cancel") }}
      </AppButton>
    </div>

    <div
      ref="listWrapper"
      class="min-h-0 overflow-y-auto overscroll-contain max-md:flex-1"
      :class="selectionOnly ? 'md:max-h-[min(400px,55vh)]' : 'md:contents'"
    >
      <div
        v-if="!searching && pinned.length > 0"
        role="group"
        :aria-label="t('picker.pinned')"
        class="flex flex-wrap gap-2 px-3 pb-2 max-md:gap-y-0 max-md:pb-0"
      >
        <button
          v-for="task in pinned"
          :key="task.id"
          type="button"
          :aria-label="chooseLabel(task)"
          :aria-haspopup="selectionOnly || !isOnline ? undefined : 'menu'"
          :aria-keyshortcuts="selectionOnly || !isOnline ? undefined : 'Shift+F10'"
          class="inline-flex h-[30px] max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-primary-soft px-3 text-meta text-primary-ink transition-colors duration-150 hover:bg-primary-soft-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary max-md:relative max-md:my-[7px] max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-[7px]"
          @click="choose(task)"
          @contextmenu="openTaskMenu(task, $event, $event.currentTarget)"
          @keydown="onTaskKeydown(task, $event)"
        >
          <span class="truncate">{{ task.title }}</span>
          <Star :size="13" aria-hidden="true" class="flex-none fill-current text-project-yellow" />
        </button>
      </div>

      <div
        ref="list"
        class="px-2 pb-2"
        :class="{ 'md:overflow-y-auto': !selectionOnly }"
        :style="listStyle"
      >
        <template v-if="!searching">
          <p v-if="tasks.length === 0" class="px-3 py-2 text-small text-fg-subtle">
            {{ t("home.empty") }}
          </p>
          <div v-if="recent.length > 0" role="group" :aria-labelledby="recentLabelId">
            <AppSectionLabel :id="recentLabelId" class="px-3 pt-3 pb-1">
              {{ t("picker.recent") }}
            </AppSectionLabel>
            <PickerTaskRow
              v-for="task in recent"
              :key="task.id"
              :task
              :choose-label="chooseLabel(task)"
              :project="projectOf(task)"
              with-project
              :nested="false"
              :running="runningByTask?.get(task.id)"
              :today-sec="todaySec.get(task.id) ?? 0"
              :highlighted="highlightedKey === `recent:${task.id}`"
              :entry-key="`recent:${task.id}`"
              :now
              :selection-only
              @choose="choose(task)"
              @pin="emit('pin', task)"
              @hover="highlight(`recent:${task.id}`)"
              @context="(event, trigger) => openTaskMenu(task, event, trigger)"
              @task-keydown="onTaskKeydown(task, $event)"
            />
          </div>
          <div v-if="branches.length > 0" role="group" :aria-labelledby="treeLabelId">
            <AppSectionLabel :id="treeLabelId" class="px-3 pt-3 pb-1">
              {{ t("picker.tree") }}
            </AppSectionLabel>
            <PickerBranch
              v-for="branch in branches"
              :key="branch.key"
              :branch
              :expanded="expandedBranches.has(branch.key)"
              :selection-only
              @toggle="toggleBranch(branch.key)"
              @edit-project="(project) => emit('editProject', project)"
              @archive-project="(project) => emit('archiveProject', project)"
            >
              <PickerTaskRow
                v-for="task in branch.tasks"
                :key="task.id"
                :task
                :choose-label="chooseLabel(task)"
                :project="branch.project"
                :with-project="false"
                nested
                :running="runningByTask?.get(task.id)"
                :today-sec="todaySec.get(task.id) ?? 0"
                :highlighted="highlightedKey === `tree:${task.id}`"
                :entry-key="`tree:${task.id}`"
                :now
                :selection-only
                @choose="choose(task)"
                @pin="emit('pin', task)"
                @hover="highlight(`tree:${task.id}`)"
                @context="(event, trigger) => openTaskMenu(task, event, trigger)"
                @task-keydown="onTaskKeydown(task, $event)"
              />
            </PickerBranch>
          </div>
        </template>
        <template v-else>
          <div v-if="found.length > 0" role="group" :aria-labelledby="foundLabelId">
            <AppSectionLabel :id="foundLabelId" class="px-3 pt-3 pb-1">
              {{ t("picker.found") }}
            </AppSectionLabel>
            <PickerTaskRow
              v-for="task in found"
              :key="task.id"
              :task
              :choose-label="chooseLabel(task)"
              :project="projectOf(task)"
              with-project
              :nested="false"
              :running="runningByTask?.get(task.id)"
              :today-sec="todaySec.get(task.id) ?? 0"
              :highlighted="highlightedKey === `found:${task.id}`"
              :entry-key="`found:${task.id}`"
              :now
              :selection-only
              @choose="choose(task)"
              @pin="emit('pin', task)"
              @hover="highlight(`found:${task.id}`)"
              @context="(event, trigger) => openTaskMenu(task, event, trigger)"
              @task-keydown="onTaskKeydown(task, $event)"
            />
          </div>
          <p v-else class="px-3 py-2 text-small text-fg-subtle">{{ t("picker.nothingFound") }}</p>
          <div
            v-if="showCreate"
            :data-entry="CREATE_KEY"
            class="mt-1 flex min-h-[46px] items-center gap-2 rounded-field px-3 transition-colors duration-150"
            :class="{ 'bg-primary-soft': highlightedKey === CREATE_KEY }"
            @pointermove="highlight(CREATE_KEY)"
          >
            <button
              type="button"
              :aria-describedby="createCaptionId"
              class="flex min-h-[46px] min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-body font-semibold text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              @click="createFromSearch"
            >
              <Plus :size="17" aria-hidden="true" class="flex-none" />
              <span class="min-w-0 truncate">
                {{ t("picker.createTask", { text: search.taskText }) }}
              </span>
            </button>
            <span
              :id="createCaptionId"
              class="max-w-[40%] flex-none truncate text-meta text-fg-subtle"
            >
              {{ createCaption }}
            </span>
          </div>
        </template>
        <button
          v-if="!selectionOnly && canAddFromNotion && isOnline"
          type="button"
          class="mt-1 flex min-h-[46px] w-full cursor-pointer items-center gap-2 rounded-field px-3 text-left text-body text-primary transition-colors duration-150 hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          @click="emit('addFromNotion')"
        >
          <ExternalLink :size="17" aria-hidden="true" class="flex-none" />
          {{ t("notionPages.title") }}
        </button>
      </div>
    </div>

    <div
      v-if="!mobile"
      class="flex items-end gap-x-3 bg-surface-page px-4 py-2.5 text-meta text-fg-subtle"
    >
      <div class="flex max-w-[520px] min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <span v-if="!selectionOnly">{{ t("picker.hint") }}</span>
        <span v-if="!selectionOnly" class="inline-flex items-center gap-1.5">
          <AppKbd>#</AppKbd>
          {{ t("picker.hintProject") }}
        </span>
        <span class="inline-flex items-center gap-1.5">
          <AppKbd><ArrowUp :size="13" /><ArrowDown :size="13" /></AppKbd>
          {{ t("picker.hintSelect") }}
        </span>
        <span class="inline-flex items-center gap-1.5">
          <AppKbd>Esc</AppKbd>
          {{ t("picker.hintClose") }}
        </span>
      </div>
      <slot v-if="!selectionOnly" name="footer-end" />
    </div>
    <PickerTaskMenu
      v-if="taskMenu && menuTask"
      :title="menuTask.title"
      :anchor="taskMenu.anchor"
      @select="selectTaskAction"
      @close="closeTaskMenu"
    />
  </PickerPanel>
</template>
