/* global chrome */

const IS_NODE_TEST =
  typeof module !== "undefined" &&
  typeof module.exports !== "undefined";

// Chrome has no containers. A Chrome profile takes their place: each profile
// runs its own copy of this extension with its own settings. Inside a profile,
// the rules' container column matches the title of the tab's tab group, and an
// empty container regex matches tabs that are not in a group. The storage keys
// keep their Firefox names so a configuration exported there imports as-is.

const TAB_GROUP_ID_NONE = -1;
const BOOKMARK_FOLDER_OTHER = "2";
// Firefox's built-in bookmark folders and their Chrome counterparts, so an
// imported Firefox configuration keeps saving bookmarks.
const FIREFOX_BOOKMARK_FOLDERS = {
  menu________: "2",
  toolbar_____: "1",
  unfiled_____: "2",
  mobile______: "3",
};
const ALL_WINDOW_TYPES = ["normal", "popup", "panel", "app", "devtools"];

// The service worker is stopped whenever it is idle, so timers live in
// chrome.alarms. An alarm only wakes the worker; requestCleanupRun() makes
// sure that cleanup passes never overlap.
const CLEANUP_ALARM_PREFIX = "cleanup:";
const RECONCILE_ALARM = "reconcile";
const RECONCILIATION_PERIOD_MINUTES = 5;
const MIN_ALARM_PERIOD_MINUTES = 0.5;

// Tabs opened by the Workspaces import are placeholder pages that hold the
// real URL until the tab is viewed. Rules and bookmarks use that real URL.
const PLACEHOLDER_PREFIX = "data:text/html,";
const PLACEHOLDER_URL_PATTERN =
  /<script>var u=("(?:[^"\\]|\\.)*");function go\(\)/;
const PLACEHOLDER_SCHEMES = ["http:", "https:", "ftp:"];

let closeThreshold = 7;
let saveFolder = BOOKMARK_FOLDER_OTHER;
let autostart = false;
let closeAllMatching = false;
let closeActive = false;
let closeAudible = false;
let closePinned = false;
let debug = false;

const tabStates = new Map();
const groupTitleCache = new Map();
const windowTypes = new Map();
let parsedIgnoreRules = [];
let parsedIntervalRules = [];
let runtimeStateSeeded = false;
let runtimeStarted = false;
let cleanupRunInFlight = false;
const queuedCleanupRuleIndexes = new Set();
let settingsApplied = Promise.resolve();
const SETTINGS_INITIALIZED_FALLBACK_KEYS = [
  "closeThreshold",
  "saveFolder",
  "closeAllMatching",
  "closeActive",
  "closeAudible",
  "closePinned",
  "debug",
  "intervalrules_url_regex",
  "intervalrules_seconds_and_container_regex",
  "ignorerules_url_regex",
  "ignorerules_container_regex",
];

function debugLog(message, details) {
  if (!debug) {
    return;
  }

  const resolvedDetails =
    typeof details === "function" ? details() : details;

  if (typeof details === "undefined") {
    console.debug("[TabAutoClose]", message);
  } else {
    console.debug("[TabAutoClose]", message, resolvedDetails);
  }
}

function updateBadge(text, color, title = "Tab AutoClose: click to turn on or off") {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setTitle({ title });
}

async function setToStorage(id, value) {
  let obj = {};
  obj[id] = value;
  return chrome.storage.local.set(obj);
}

function coerceStoredValue(type, value) {
  if (typeof value === type) {
    return value;
  }

  if (type === "boolean" && typeof value === "string") {
    const normalizedValue = value.trim().toLowerCase();

    if (normalizedValue === "true") {
      return true;
    }
    if (normalizedValue === "false") {
      return false;
    }
  }

  if (type === "number" && typeof value === "string" && value.trim() !== "") {
    const parsedValue = parseInt(value, 10);

    if (!Number.isNaN(parsedValue)) {
      return parsedValue;
    }
  }

  return undefined;
}

async function getFromStorage(type, id, fallback) {
  let tmp = await chrome.storage.local.get(id);
  const coercedValue = coerceStoredValue(type, tmp[id]);

  if (typeof coercedValue !== "undefined") {
    if (coercedValue !== tmp[id]) {
      await setToStorage(id, coercedValue);
    }

    return coercedValue;
  }

  await setToStorage(id, fallback);
  return fallback;
}

async function getDebugFromStorage() {
  const tmp = await chrome.storage.local.get("debug");

  if (tmp.debug === true) {
    return true;
  }

  if (typeof tmp.debug === "string") {
    return tmp.debug.trim().toLowerCase() === "true";
  }

  return false;
}

async function getSettingsInitializedFromStorage() {
  const tmp = await chrome.storage.local.get("settingsInitialized");
  const initialized = coerceStoredValue("boolean", tmp.settingsInitialized);

  if (initialized === true) {
    return true;
  }

  const legacyConfig = await chrome.storage.local.get(
    SETTINGS_INITIALIZED_FALLBACK_KEYS,
  );

  return SETTINGS_INITIALIZED_FALLBACK_KEYS.some(
    (key) => typeof legacyConfig[key] !== "undefined",
  );
}

function normalizeSaveFolder(folderId) {
  if (Object.prototype.hasOwnProperty.call(FIREFOX_BOOKMARK_FOLDERS, folderId)) {
    return FIREFOX_BOOKMARK_FOLDERS[folderId];
  }

  return folderId;
}

function effectiveTabUrl(url) {
  if (typeof url !== "string") {
    return "";
  }

  if (!url.startsWith(PLACEHOLDER_PREFIX)) {
    return url;
  }

  try {
    const html = decodeURIComponent(url.slice(PLACEHOLDER_PREFIX.length));
    const match = PLACEHOLDER_URL_PATTERN.exec(html);

    if (match === null) {
      return url;
    }

    const realUrl = JSON.parse(match[1]);

    if (
      typeof realUrl === "string" &&
      PLACEHOLDER_SCHEMES.includes(new URL(realUrl).protocol)
    ) {
      return realUrl;
    }
  } catch (e) {
    // Not one of our placeholders after all.
  }

  return url;
}

function parseIgnoreRules(
  ignorerulesStr_group_regexs,
  ignorerulesStr_url_regexs,
) {
  const ignoreRules = [];
  const groupRegexes = ignorerulesStr_group_regexs.split("\n");
  const urlRegexes = ignorerulesStr_url_regexs.split("\n");

  for (let i = 0; i < groupRegexes.length && i < urlRegexes.length; i++) {
    try {
      const left = groupRegexes[i].trim();
      const right = urlRegexes[i].trim();

      if (!left.startsWith("#") && !right.startsWith("#")) {
        const groupTitleMatcher = left === "" ? null : new RegExp(left);
        const urlMatcher = right === "" ? null : new RegExp(right);

        if (groupTitleMatcher !== null || urlMatcher !== null) {
          ignoreRules.push({
            groupTitleMatcher,
            urlMatcher,
            requiresGroupTitle: groupTitleMatcher !== null,
          });
        }
      }
    } catch (e) {
      console.error(e);
    }
  }

  return ignoreRules;
}

function parseIntervalRules(
  intervalrulesStr_seconds_and_group_regexs,
  intervalrulesStr_url_regexs,
) {
  const intervalRules = [];
  const timeMsAndGroupRegexes =
    intervalrulesStr_seconds_and_group_regexs.split("\n");
  const urlRegexes = intervalrulesStr_url_regexs.split("\n");

  for (
    let i = 0;
    i < timeMsAndGroupRegexes.length && i < urlRegexes.length;
    i++
  ) {
    try {
      let left = timeMsAndGroupRegexes[i].trim();
      let right = urlRegexes[i].trim();

      if (
        !left.startsWith("#") &&
        !right.startsWith("#") &&
        right !== "" &&
        left !== ""
      ) {
        const leftParts = left.split(",");
        if (leftParts.length < 2) {
          continue;
        }

        const minIdleTimeSecondsRaw = leftParts[0].trim();
        if (!/^\d+$/.test(minIdleTimeSecondsRaw)) {
          continue;
        }

        const minIdleTimeMilliSecs = parseInt(minIdleTimeSecondsRaw, 10) * 1000;

        left = leftParts.slice(1).join(",");

        intervalRules.push({
          minIdleTimeMilliSecs,
          groupTitleMatcher: left === "" ? null : new RegExp(left),
          urlMatcher: new RegExp(right),
          requiresGroupTitle: true,
        });
      }
    } catch (e) {
      console.error(e);
    }
  }

  return intervalRules;
}

async function getGroupTitleFromGroupId(groupId) {
  if (typeof groupId !== "number" || groupId === TAB_GROUP_ID_NONE) {
    return null;
  }

  try {
    const group = await chrome.tabGroups.get(groupId);
    return typeof group.title === "string" ? group.title : "";
  } catch (e) {
    // The group is gone, so the tab is no longer in it.
  }

  return null;
}

async function getCachedGroupTitle(groupId) {
  if (!groupTitleCache.has(groupId)) {
    groupTitleCache.set(groupId, await getGroupTitleFromGroupId(groupId));
  }

  return groupTitleCache.get(groupId);
}

function windowTypeOf(tab) {
  if (typeof tab.windowType === "string") {
    return tab.windowType;
  }

  return windowTypes.get(tab.windowId) || "normal";
}

function groupIdOf(tab) {
  return typeof tab.groupId === "number" ? tab.groupId : TAB_GROUP_ID_NONE;
}

function buildTabState(tab) {
  const now = Date.now();

  return {
    id: tab.id,
    windowId: tab.windowId,
    windowType: windowTypeOf(tab),
    url: effectiveTabUrl(tab.url),
    title: typeof tab.title === "string" ? tab.title : "",
    active: tab.active === true,
    audible: tab.audible === true,
    pinned: tab.pinned === true,
    groupId: groupIdOf(tab),
    groupTitle: null,
    lastActivatedAt: tab.active
      ? now
      : typeof tab.lastAccessed === "number"
        ? tab.lastAccessed
        : now,
  };
}

function mergeTabState(existingState, patch) {
  if (!existingState) {
    return {
      id: patch.id,
      windowId: patch.windowId,
      windowType: patch.windowType,
      url: patch.url || "",
      title: patch.title || "",
      active: patch.active === true,
      audible: patch.audible === true,
      pinned: patch.pinned === true,
      groupId:
        typeof patch.groupId === "number" ? patch.groupId : TAB_GROUP_ID_NONE,
      groupTitle:
        typeof patch.groupTitle === "undefined" ? null : patch.groupTitle,
      lastActivatedAt:
        typeof patch.lastActivatedAt === "number" ? patch.lastActivatedAt : 0,
    };
  }

  const nextState = { ...existingState };

  Object.keys(patch).forEach((key) => {
    if (typeof patch[key] !== "undefined") {
      nextState[key] = patch[key];
    }
  });

  return nextState;
}

function upsertTabState(tab, patch = {}) {
  if (typeof tab.id !== "number") {
    return null;
  }

  const existingState = tabStates.get(tab.id);
  const nextState = existingState
    ? mergeTabState(existingState, {
        id: tab.id,
        windowId: tab.windowId,
        windowType: windowTypeOf(tab),
        url: effectiveTabUrl(tab.url),
        title: typeof tab.title === "string" ? tab.title : "",
        active: tab.active === true,
        audible: tab.audible === true,
        pinned: tab.pinned === true,
        groupId: groupIdOf(tab),
        ...patch,
      })
    : mergeTabState(null, {
        ...buildTabState(tab),
        ...patch,
      });

  if (
    existingState &&
    nextState.groupId !== existingState.groupId &&
    typeof patch.groupTitle === "undefined"
  ) {
    nextState.groupTitle = null;
  }

  tabStates.set(tab.id, nextState);
  debugLog(existingState ? "State entry updated" : "State entry created", {
    id: nextState.id,
    windowId: nextState.windowId,
    windowType: nextState.windowType,
    url: nextState.url,
    active: nextState.active,
    audible: nextState.audible,
    pinned: nextState.pinned,
  });

  return nextState;
}

async function ensureGroupTitleForState(state) {
  if (state === null || typeof state === "undefined") {
    return null;
  }

  const groupTitle = await getCachedGroupTitle(state.groupId);

  if (state.groupTitle !== groupTitle) {
    tabStates.set(state.id, {
      ...state,
      groupTitle,
    });
  }

  return groupTitle;
}

async function refreshTrackedTab(tabId, reason = "refresh", carriedState) {
  try {
    const previousState = carriedState || tabStates.get(tabId);
    const tab = await chrome.tabs.get(tabId);
    const state = upsertTabState(
      tab,
      previousState
        ? {
            lastActivatedAt: previousState.lastActivatedAt,
          }
        : undefined,
    );

    if (state && state.active && (!previousState || previousState.active !== true)) {
      markTabActive(tabId, tab.windowId, Date.now());
    }
  } catch (e) {
    tabStates.delete(tabId);
    debugLog("State refresh skipped because tab is unavailable", {
      tabId,
      reason,
      error: e && e.message ? e.message : String(e),
    });
  }
}

function markTabActive(tabId, windowId, activatedAt = Date.now()) {
  for (const [trackedTabId, state] of tabStates.entries()) {
    if (state.windowId !== windowId) {
      continue;
    }

    if (trackedTabId === tabId) {
      tabStates.set(trackedTabId, {
        ...state,
        active: true,
        lastActivatedAt: activatedAt,
      });
      continue;
    }

    if (state.active) {
      tabStates.set(trackedTabId, {
        ...state,
        active: false,
      });
    }
  }
}

async function seedWindowTypes() {
  const windows = await chrome.windows.getAll({ windowTypes: ALL_WINDOW_TYPES });
  windowTypes.clear();
  windows.forEach((win) => {
    windowTypes.set(win.id, win.type);
  });
}

async function seedRuntimeState() {
  await seedWindowTypes();
  const existingTabs = await chrome.tabs.query({});
  tabStates.clear();

  existingTabs.forEach((tab) => {
    upsertTabState(tab);
  });

  for (const tab of existingTabs) {
    if (tab.active === true) {
      markTabActive(tab.id, tab.windowId, Date.now());
    }
  }

  runtimeStateSeeded = true;
  debugLog("Startup seeding count", () => ({
    totalTabs: tabStates.size,
  }));
}

async function ensureRuntimeStarted() {
  if (runtimeStarted) {
    return;
  }

  try {
    await seedRuntimeState();
  } catch (e) {
    runtimeStateSeeded = false;
    console.error(e);
    throw e;
  }

  runtimeStarted = true;
}

function matchesRuleGroup(rule, groupTitle) {
  if (rule.groupTitleMatcher === null) {
    return groupTitle === null;
  }

  if (groupTitle === null) {
    return false;
  }

  return rule.groupTitleMatcher.test(groupTitle);
}

async function isIgnoredTab(state) {
  for (const rule of parsedIgnoreRules) {
    const groupTitle = rule.requiresGroupTitle
      ? await ensureGroupTitleForState(state)
      : null;
    const matchesGroup =
      !rule.requiresGroupTitle || matchesRuleGroup(rule, groupTitle);
    const matchesUrl =
      rule.urlMatcher === null || rule.urlMatcher.test(state.url);

    if (matchesGroup && matchesUrl) {
      debugLog("Skipping ignored tab", {
        id: state.id,
        url: state.url,
        group: groupTitle,
      });
      return true;
    }
  }

  return false;
}

async function handleCloseFailure(tabId, error) {
  try {
    await chrome.tabs.get(tabId);
  } catch (getError) {
    tabStates.delete(tabId);
    debugLog("Removed stale tab after close failure", {
      tabId,
      error: error && error.message ? error.message : String(error),
    });
    return;
  }

  console.error(error);
}

function reportBookmarkFailure(error) {
  updateBadge(
    "err",
    "#cc0000",
    `Tab AutoClose: tabs are kept open because bookmarks cannot be saved ` +
      `to the selected folder (${error && error.message ? error.message : error}). ` +
      `Pick a folder in the options.`,
  );
}

async function tabCleanUp(rule) {
  if (!autostart || !runtimeStateSeeded) {
    return;
  }

  const epochNow = Date.now();
  const effectiveCloseActive = closeAllMatching || closeActive;
  const effectiveCloseAudible = closeAllMatching || closeAudible;
  const effectiveClosePinned = closeAllMatching || closePinned;
  const candidates = [];

  debugLog("Starting tab cleanup", () => ({
    minIdleTimeMilliSecs: rule.minIdleTimeMilliSecs,
    closeThreshold,
    effectiveCloseActive,
    effectiveCloseAudible,
    effectiveClosePinned,
    trackedTabs: tabStates.size,
  }));

  for (const state of Array.from(tabStates.values())) {
    if (state.windowType !== "normal") {
      continue;
    }
    if (!effectiveCloseActive && state.active) {
      continue;
    }
    if (!effectiveCloseAudible && state.audible) {
      continue;
    }
    if (!effectiveClosePinned && state.pinned) {
      continue;
    }
    if (await isIgnoredTab(state)) {
      continue;
    }

    const groupTitle = rule.requiresGroupTitle
      ? await ensureGroupTitleForState(state)
      : null;

    if (!matchesRuleGroup(rule, groupTitle)) {
      debugLog("Skipping tab due to tab group mismatch", {
        id: state.id,
        url: state.url,
        group: groupTitle,
      });
      continue;
    }

    if (!rule.urlMatcher.test(state.url)) {
      debugLog("Skipping tab due to URL mismatch", {
        id: state.id,
        url: state.url,
      });
      continue;
    }

    const idleMs = epochNow - state.lastActivatedAt;
    if (idleMs < rule.minIdleTimeMilliSecs) {
      debugLog("Skipping tab due to idle time", {
        id: state.id,
        url: state.url,
        idleMs,
        requiredIdleMs: rule.minIdleTimeMilliSecs,
      });
      continue;
    }

    candidates.push({
      state,
      groupTitle,
      idleMs,
    });
  }

  candidates.sort((a, b) => a.state.lastActivatedAt - b.state.lastActivatedAt);

  debugLog("Tabs eligible after in-memory filtering", () => ({
    count: candidates.length,
    tabs: candidates.map(({ state }) => ({
      id: state.id,
      url: state.url,
      active: state.active,
      audible: state.audible,
      pinned: state.pinned,
      lastActivatedAt: state.lastActivatedAt,
    })),
  }));

  let maxNbOfTabsToClose = candidates.length - closeThreshold;
  if (maxNbOfTabsToClose < 1) {
    debugLog("Nothing to close", () => ({
      eligibleTabs: candidates.length,
      closeThreshold,
    }));
    return;
  }

  for (const candidate of candidates) {
    if (maxNbOfTabsToClose < 1) {
      break;
    }

    const { state, idleMs } = candidate;

    if (typeof saveFolder === "string" && saveFolder !== "") {
      try {
        // Awaited, unlike in Firefox: a tab is only closed once its bookmark
        // exists, so a missing folder cannot lose tabs.
        await chrome.bookmarks.create({
          title: state.title,
          url: state.url,
          parentId: saveFolder,
        });
      } catch (e) {
        console.error(e);
        reportBookmarkFailure(e);
        return;
      }
    }

    try {
      debugLog("Closing tab", {
        id: state.id,
        url: state.url,
        idleMs,
      });
      await chrome.tabs.remove(state.id);
      tabStates.delete(state.id);
      debugLog("Closed tab successfully", {
        id: state.id,
        url: state.url,
        idleMs,
      });
      maxNbOfTabsToClose--;
    } catch (e) {
      await handleCloseFailure(state.id, e);
    }
  }
}

async function requestCleanupRun(ruleIndex) {
  queuedCleanupRuleIndexes.add(ruleIndex);

  if (cleanupRunInFlight) {
    debugLog("Cleanup already running, rule queued", { ruleIndex });
    return;
  }

  cleanupRunInFlight = true;
  debugLog("Cleanup lock acquired", { ruleIndex });

  try {
    while (queuedCleanupRuleIndexes.size > 0) {
      const [nextIndex] = queuedCleanupRuleIndexes;
      queuedCleanupRuleIndexes.delete(nextIndex);
      const rule = parsedIntervalRules[nextIndex];

      if (!rule) {
        continue;
      }

      try {
        await tabCleanUp(rule);
      } catch (e) {
        console.error(e);
      }
    }
  } finally {
    cleanupRunInFlight = false;
  }
}

async function validateTrackedStateAgainstLiveQuery() {
  if (!debug) {
    return;
  }

  try {
    const liveNormalTabs = await chrome.tabs.query({
      windowType: "normal",
    });
    const trackedNormalTabs = Array.from(tabStates.values()).filter(
      (state) => state.windowType === "normal",
    );

    debugLog("Tracked state validation", {
      trackedNormalTabs: trackedNormalTabs.length,
      liveNormalTabs: liveNormalTabs.length,
    });
  } catch (e) {
    console.error(e);
  }
}

async function reconcileTrackedState() {
  if (!runtimeStateSeeded) {
    return;
  }

  await seedWindowTypes();
  const liveTabs = await chrome.tabs.query({});
  const liveTabsById = new Map(liveTabs.map((tab) => [tab.id, tab]));
  let corrections = 0;

  for (const tab of liveTabs) {
    const trackedState = tabStates.get(tab.id);

    if (!trackedState) {
      upsertTabState(tab);
      corrections++;
      continue;
    }

    const expectedTitle = typeof tab.title === "string" ? tab.title : "";

    if (
      trackedState.windowId !== tab.windowId ||
      trackedState.windowType !== windowTypeOf(tab) ||
      trackedState.url !== effectiveTabUrl(tab.url) ||
      trackedState.title !== expectedTitle ||
      trackedState.active !== (tab.active === true) ||
      trackedState.audible !== (tab.audible === true) ||
      trackedState.pinned !== (tab.pinned === true) ||
      trackedState.groupId !== groupIdOf(tab)
    ) {
      upsertTabState(tab, {
        lastActivatedAt: trackedState.lastActivatedAt,
      });
      corrections++;
    }

    if (tab.active === true && trackedState.active !== true) {
      markTabActive(tab.id, tab.windowId, Date.now());
      corrections++;
    }
  }

  for (const tabId of Array.from(tabStates.keys())) {
    if (!liveTabsById.has(tabId)) {
      tabStates.delete(tabId);
      corrections++;
    }
  }

  const activeTabIdsByWindow = new Map();
  for (const state of tabStates.values()) {
    if (state.active !== true) {
      continue;
    }

    if (!activeTabIdsByWindow.has(state.windowId)) {
      activeTabIdsByWindow.set(state.windowId, []);
    }

    activeTabIdsByWindow.get(state.windowId).push(state.id);
  }

  for (const [windowId, activeTabIds] of activeTabIdsByWindow.entries()) {
    if (activeTabIds.length > 1) {
      console.warn("[TabAutoClose] Multiple tracked active tabs", {
        windowId,
        activeTabIds,
      });
    }
  }

  debugLog("Reconciliation corrections", {
    corrections,
    trackedTabs: tabStates.size,
    liveTabs: liveTabs.length,
  });

  await validateTrackedStateAgainstLiveQuery();
}

function alarmPeriodMinutes(rule) {
  return Math.max(MIN_ALARM_PERIOD_MINUTES, rule.minIdleTimeMilliSecs / 60000);
}

function desiredAlarms(enabled, intervalRules) {
  const desired = new Map();

  if (!enabled) {
    return desired;
  }

  intervalRules.forEach((rule, index) => {
    desired.set(`${CLEANUP_ALARM_PREFIX}${index}`, alarmPeriodMinutes(rule));
  });
  desired.set(RECONCILE_ALARM, RECONCILIATION_PERIOD_MINUTES);

  return desired;
}

// Re-creating an alarm restarts its countdown, and the worker restarts far
// more often than a long rule's interval. Alarms that already have the right
// period are left alone so they keep their schedule.
async function syncAlarms(desired) {
  const existing = await chrome.alarms.getAll();
  const kept = new Set();

  for (const alarm of existing) {
    if (desired.get(alarm.name) === alarm.periodInMinutes) {
      kept.add(alarm.name);
    } else {
      await chrome.alarms.clear(alarm.name);
    }
  }

  for (const [name, periodInMinutes] of desired) {
    if (!kept.has(name)) {
      await chrome.alarms.create(name, { periodInMinutes });
    }
  }

  debugLog("Alarms synced", () => ({
    kept: Array.from(kept),
    created: Array.from(desired.keys()).filter((name) => !kept.has(name)),
  }));
}

async function reloadParsedRulesFromStorage() {
  parsedIgnoreRules = parseIgnoreRules(
    await getFromStorage("string", "ignorerules_container_regex", ""),
    await getFromStorage("string", "ignorerules_url_regex", ""),
  );
  parsedIntervalRules = parseIntervalRules(
    await getFromStorage("string", "intervalrules_seconds_and_container_regex", ""),
    await getFromStorage("string", "intervalrules_url_regex", ""),
  );
  groupTitleCache.clear();
}

async function onBAClicked() {
  await settingsApplied;
  await setToStorage("autostart", !autostart);
}

function onInstalled(details) {
  if (!details || details.reason !== "install") {
    return;
  }

  chrome.runtime.openOptionsPage().catch((e) => {
    console.error(e);
  });
}

async function checkSaveFolder() {
  if (typeof saveFolder !== "string" || saveFolder === "") {
    return true;
  }

  try {
    await chrome.bookmarks.get(saveFolder);
    return true;
  } catch (e) {
    reportBookmarkFailure(e);
    return false;
  }
}

async function onStorageChanged() {
  const settingsInitialized = await getSettingsInitializedFromStorage();

  if (!settingsInitialized) {
    runtimeStarted = false;
    runtimeStateSeeded = false;
    await syncAlarms(desiredAlarms(false, []));
    updateBadge("cfg", "#808080");
    return;
  }

  if (!runtimeStarted) {
    await ensureRuntimeStarted();
  }

  autostart = await getFromStorage("boolean", "autostart", false);
  const storedSaveFolder = await getFromStorage(
    "string",
    "saveFolder",
    BOOKMARK_FOLDER_OTHER,
  );
  saveFolder = normalizeSaveFolder(storedSaveFolder);
  if (saveFolder !== storedSaveFolder) {
    await setToStorage("saveFolder", saveFolder);
  }
  closeThreshold = await getFromStorage(
    "number",
    "closeThreshold",
    closeThreshold,
  );
  closeAllMatching = await getFromStorage("boolean", "closeAllMatching", false);
  closeActive = await getFromStorage("boolean", "closeActive", false);
  closeAudible = await getFromStorage("boolean", "closeAudible", false);
  closePinned = await getFromStorage("boolean", "closePinned", false);
  debug = await getDebugFromStorage();

  await reloadParsedRulesFromStorage();

  debugLog("Storage changed", () => ({
    autostart,
    closeThreshold,
    closeAllMatching,
    closeActive,
    closeAudible,
    closePinned,
    debug,
    saveFolder,
    parsedIgnoreRules: parsedIgnoreRules.length,
    parsedIntervalRules: parsedIntervalRules.length,
  }));

  if (!autostart) {
    await syncAlarms(desiredAlarms(false, []));
    updateBadge("off", "#cc0000");
    return;
  }

  if (!runtimeStateSeeded) {
    await syncAlarms(desiredAlarms(false, []));
    console.warn("[TabAutoClose] Cleanup not started because runtime state is not seeded.");
    return;
  }

  updateBadge("on", "#008800");
  await checkSaveFolder();
  await syncAlarms(desiredAlarms(true, parsedIntervalRules));
  await reconcileTrackedState();
}

// Storage events, the options page and the toolbar button can all ask for the
// settings to be applied. Running them one at a time keeps alarm syncing from
// racing itself, and tab events wait for the latest settings.
function scheduleApplySettings() {
  settingsApplied = settingsApplied
    .catch(() => {})
    .then(() => onStorageChanged())
    .catch((e) => {
      console.error(e);
    });
  return settingsApplied;
}

function whenRunning(handler) {
  return (...args) => {
    settingsApplied
      .then(() => (runtimeStarted ? handler(...args) : undefined))
      .catch((e) => {
        console.error(e);
      });
  };
}

async function handleAlarm(alarm) {
  await settingsApplied;

  if (!autostart || !runtimeStateSeeded) {
    return;
  }

  if (alarm.name === RECONCILE_ALARM) {
    await reconcileTrackedState();
    return;
  }

  if (alarm.name.startsWith(CLEANUP_ALARM_PREFIX)) {
    const ruleIndex = parseInt(alarm.name.slice(CLEANUP_ALARM_PREFIX.length), 10);

    if (!Number.isNaN(ruleIndex)) {
      await requestCleanupRun(ruleIndex);
    }
  }
}

// Chrome only delivers the event that woke the service worker to listeners
// that are registered synchronously, so every listener is added up front and
// waits for the settings before it does anything.
function registerEventListeners() {
  chrome.runtime.onInstalled.addListener(onInstalled);
  chrome.action.onClicked.addListener(() => {
    onBAClicked().catch((e) => {
      console.error(e);
    });
  });
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local") {
      scheduleApplySettings();
    }
  });
  chrome.runtime.onMessage.addListener((data) => {
    if (data && data.cmd === "storageChanged") {
      scheduleApplySettings();
    }
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    handleAlarm(alarm).catch((e) => {
      console.error(e);
    });
  });

  chrome.windows.onCreated.addListener(
    (win) => {
      windowTypes.set(win.id, win.type);
    },
    { windowTypes: ALL_WINDOW_TYPES },
  );
  chrome.windows.onRemoved.addListener(
    (windowId) => {
      windowTypes.delete(windowId);
    },
    { windowTypes: ALL_WINDOW_TYPES },
  );
  chrome.tabGroups.onUpdated.addListener((group) => {
    groupTitleCache.delete(group.id);
  });
  chrome.tabGroups.onRemoved.addListener((group) => {
    groupTitleCache.delete(group.id);
  });

  chrome.tabs.onCreated.addListener(whenRunning((tab) => {
    const createdAt = Date.now();
    upsertTabState(tab, {
      lastActivatedAt:
        typeof tab.lastAccessed === "number" ? tab.lastAccessed : createdAt,
    });

    if (tab.active === true) {
      markTabActive(tab.id, tab.windowId, createdAt);
    }
  }));

  chrome.tabs.onUpdated.addListener(whenRunning((tabId, changeInfo, tab) => {
    const existingState = tabStates.get(tabId);

    if (!existingState) {
      return refreshTrackedTab(tabId, "onUpdated");
    }

    const nextPatch = {
      windowId: tab && typeof tab.windowId === "number" ? tab.windowId : undefined,
      windowType: tab ? windowTypeOf(tab) : undefined,
      url:
        typeof changeInfo.url === "string"
          ? effectiveTabUrl(changeInfo.url)
          : tab && typeof tab.url === "string"
            ? effectiveTabUrl(tab.url)
            : undefined,
      title:
        typeof changeInfo.title === "string"
          ? changeInfo.title
          : tab && typeof tab.title === "string"
            ? tab.title
            : undefined,
      active: tab && typeof tab.active === "boolean" ? tab.active : undefined,
      audible:
        typeof changeInfo.audible === "boolean"
          ? changeInfo.audible
          : tab && typeof tab.audible === "boolean"
            ? tab.audible
            : undefined,
      pinned:
        typeof changeInfo.pinned === "boolean"
          ? changeInfo.pinned
          : tab && typeof tab.pinned === "boolean"
            ? tab.pinned
            : undefined,
      groupId:
        typeof changeInfo.groupId === "number"
          ? changeInfo.groupId
          : tab && typeof tab.groupId === "number"
            ? tab.groupId
            : undefined,
    };

    const mergedState = mergeTabState(existingState, nextPatch);

    if (
      typeof nextPatch.groupId === "number" &&
      nextPatch.groupId !== existingState.groupId
    ) {
      mergedState.groupTitle = null;
    }

    tabStates.set(tabId, mergedState);
    debugLog("State entry updated", {
      id: tabId,
      changedKeys: Object.keys(changeInfo),
    });

    if (mergedState.active === true && existingState.active !== true) {
      markTabActive(tabId, mergedState.windowId, Date.now());
    }

    return undefined;
  }));

  chrome.tabs.onActivated.addListener(whenRunning(({ tabId, windowId }) => {
    if (!tabStates.has(tabId)) {
      return refreshTrackedTab(tabId, "onActivated");
    }

    markTabActive(tabId, windowId, Date.now());
    return undefined;
  }));

  chrome.tabs.onRemoved.addListener(whenRunning((tabId) => {
    if (tabStates.delete(tabId)) {
      debugLog("State entry removed", {
        tabId,
      });
    }
  }));

  // Chrome swaps in a new tab id when a prerendered page replaces a tab.
  chrome.tabs.onReplaced.addListener(whenRunning((addedTabId, removedTabId) => {
    const previousState = tabStates.get(removedTabId);
    tabStates.delete(removedTabId);
    return refreshTrackedTab(addedTabId, "onReplaced", previousState);
  }));

  chrome.tabs.onAttached.addListener(whenRunning((tabId, attachInfo) => {
    const existingState = tabStates.get(tabId);

    if (!existingState) {
      return refreshTrackedTab(tabId, "onAttached");
    }

    tabStates.set(tabId, {
      ...existingState,
      windowId: attachInfo.newWindowId,
    });
    return refreshTrackedTab(tabId, "onAttached");
  }));

  chrome.tabs.onDetached.addListener(whenRunning((tabId, detachInfo) => {
    const existingState = tabStates.get(tabId);

    if (!existingState) {
      return refreshTrackedTab(tabId, "onDetached");
    }

    tabStates.set(tabId, {
      ...existingState,
      windowId: detachInfo.oldWindowId,
    });
    return undefined;
  }));
}

function resetRuntimeStateForTests() {
  closeThreshold = 7;
  saveFolder = BOOKMARK_FOLDER_OTHER;
  autostart = false;
  closeAllMatching = false;
  closeActive = false;
  closeAudible = false;
  closePinned = false;
  debug = false;
  tabStates.clear();
  groupTitleCache.clear();
  windowTypes.clear();
  parsedIgnoreRules = [];
  parsedIntervalRules = [];
  runtimeStateSeeded = false;
  runtimeStarted = false;
  cleanupRunInFlight = false;
  queuedCleanupRuleIndexes.clear();
  settingsApplied = Promise.resolve();
}

function configureRuntimeForTests(config = {}) {
  if (typeof config.closeThreshold !== "undefined") {
    closeThreshold = config.closeThreshold;
  }
  if (typeof config.saveFolder !== "undefined") {
    saveFolder = config.saveFolder;
  }
  if (typeof config.autostart !== "undefined") {
    autostart = config.autostart;
  }
  if (typeof config.closeAllMatching !== "undefined") {
    closeAllMatching = config.closeAllMatching;
  }
  if (typeof config.closeActive !== "undefined") {
    closeActive = config.closeActive;
  }
  if (typeof config.closeAudible !== "undefined") {
    closeAudible = config.closeAudible;
  }
  if (typeof config.closePinned !== "undefined") {
    closePinned = config.closePinned;
  }
  if (typeof config.debug !== "undefined") {
    debug = config.debug;
  }
  if (typeof config.runtimeStateSeeded !== "undefined") {
    runtimeStateSeeded = config.runtimeStateSeeded;
  }
  if (typeof config.parsedIgnoreRules !== "undefined") {
    parsedIgnoreRules = config.parsedIgnoreRules;
  }
  if (typeof config.parsedIntervalRules !== "undefined") {
    parsedIntervalRules = config.parsedIntervalRules;
  }
  if (typeof config.windowTypes !== "undefined") {
    windowTypes.clear();
    Object.entries(config.windowTypes).forEach(([windowId, type]) => {
      windowTypes.set(Number(windowId), type);
    });
  }
}

if (IS_NODE_TEST) {
  module.exports = {
    coerceStoredValue,
    normalizeSaveFolder,
    effectiveTabUrl,
    parseIgnoreRules,
    parseIntervalRules,
    buildTabState,
    mergeTabState,
    upsertTabState,
    markTabActive,
    matchesRuleGroup,
    tabCleanUp,
    requestCleanupRun,
    alarmPeriodMinutes,
    desiredAlarms,
    syncAlarms,
    resetRuntimeStateForTests,
    configureRuntimeForTests,
    getTrackedTabStatesForTests: () => new Map(tabStates),
  };
} else {
  registerEventListeners();
  scheduleApplySettings();
}
