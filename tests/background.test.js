const test = require("node:test");
const assert = require("node:assert/strict");

const background = require("../background.js");

test.beforeEach(() => {
  background.resetRuntimeStateForTests();
});

test("coerceStoredValue normalizes booleans and numbers from storage", () => {
  assert.equal(background.coerceStoredValue("boolean", true), true);
  assert.equal(background.coerceStoredValue("boolean", " true "), true);
  assert.equal(background.coerceStoredValue("boolean", "FALSE"), false);
  assert.equal(background.coerceStoredValue("boolean", "maybe"), undefined);

  assert.equal(background.coerceStoredValue("number", 42), 42);
  assert.equal(background.coerceStoredValue("number", "17"), 17);
  assert.equal(background.coerceStoredValue("number", " 08 "), 8);
  assert.equal(background.coerceStoredValue("number", ""), undefined);
  assert.equal(background.coerceStoredValue("number", "abc"), undefined);
});

test("parseIgnoreRules keeps valid rules and skips comments and empty pairs", () => {
  const rules = background.parseIgnoreRules(
    [
      "Personal",
      "",
      "# comment",
      "Work",
      "",
      "",
    ].join("\n"),
    [
      "example\\.com",
      "mozilla\\.org",
      "# comment",
      "",
      "",
      "^https://docs\\.",
    ].join("\n"),
  );

  assert.equal(rules.length, 4);
  assert.equal(rules[0].requiresGroupTitle, true);
  assert.equal(rules[0].groupTitleMatcher.test("Personal"), true);
  assert.equal(rules[0].urlMatcher.test("https://example.com"), true);

  assert.equal(rules[1].requiresGroupTitle, false);
  assert.equal(rules[1].groupTitleMatcher, null);
  assert.equal(rules[1].urlMatcher.test("https://mozilla.org"), true);

  assert.equal(rules[2].requiresGroupTitle, true);
  assert.equal(rules[2].groupTitleMatcher.test("Work"), true);
  assert.equal(rules[2].urlMatcher, null);

  assert.equal(rules[3].requiresGroupTitle, false);
  assert.equal(rules[3].groupTitleMatcher, null);
  assert.equal(rules[3].urlMatcher.test("https://docs.example"), true);
});

test("parseIntervalRules parses valid rows and ignores malformed input", () => {
  const rules = background.parseIntervalRules(
    [
      "30,Personal",
      "bad,Work",
      "15",
      "# comment",
      "45,",
      "90,Shopping,Archive",
    ].join("\n"),
    [
      "example\\.com",
      "ignored\\.com",
      "missing-container\\.com",
      "# comment",
      "docs\\.",
      "shop\\.",
    ].join("\n"),
  );

  assert.equal(rules.length, 3);

  assert.deepEqual(
    rules.map((rule) => rule.minIdleTimeMilliSecs),
    [30000, 45000, 90000],
  );
  assert.equal(rules[0].groupTitleMatcher.test("Personal"), true);
  assert.equal(rules[1].groupTitleMatcher, null);
  assert.equal(rules[1].urlMatcher.test("https://docs.example"), true);
  assert.equal(rules[2].groupTitleMatcher.test("Shopping,Archive"), true);
});

test("buildTabState applies defaults and tracks active timestamps", () => {
  const originalNow = Date.now;
  Date.now = () => 123456;

  try {
    const activeState = background.buildTabState({
      id: 1,
      windowId: 10,
      active: true,
      url: "https://example.com",
      title: "Example",
      groupId: 5,
    });
    assert.equal(activeState.lastActivatedAt, 123456);
    assert.equal(activeState.windowType, "normal");
    assert.equal(activeState.audible, false);
    assert.equal(activeState.pinned, false);

    const inactiveState = background.buildTabState({
      id: 2,
      windowId: 10,
      active: false,
      lastAccessed: 9000,
    });
    assert.equal(inactiveState.lastActivatedAt, 9000);
    assert.equal(inactiveState.url, "");
    assert.equal(inactiveState.title, "");
    assert.equal(inactiveState.groupId, -1);
  } finally {
    Date.now = originalNow;
  }
});

test("markTabActive keeps one active tab per window", () => {
  background.upsertTabState({
    id: 1,
    windowId: 10,
    active: true,
    url: "https://one.example",
  });
  background.upsertTabState({
    id: 2,
    windowId: 10,
    active: false,
    url: "https://two.example",
  });
  background.upsertTabState({
    id: 3,
    windowId: 20,
    active: true,
    url: "https://three.example",
  });

  background.markTabActive(2, 10, 777);

  const tracked = background.getTrackedTabStatesForTests();
  assert.equal(tracked.get(1).active, false);
  assert.equal(tracked.get(2).active, true);
  assert.equal(tracked.get(2).lastActivatedAt, 777);
  assert.equal(tracked.get(3).active, true);
});

test("matchesRuleGroup handles ungrouped tabs and regex-backed tab group rules", () => {
  assert.equal(
    background.matchesRuleGroup(
      { groupTitleMatcher: null },
      null,
    ),
    true,
  );
  assert.equal(
    background.matchesRuleGroup(
      { groupTitleMatcher: null },
      "Personal",
    ),
    false,
  );
  assert.equal(
    background.matchesRuleGroup(
      { groupTitleMatcher: /Work/ },
      "Work",
    ),
    true,
  );
  assert.equal(
    background.matchesRuleGroup(
      { groupTitleMatcher: /Work/ },
      null,
    ),
    false,
  );
});

test("tabCleanUp closes the oldest eligible tabs beyond the threshold and bookmarks them", async () => {
  const removedTabIds = [];
  const bookmarkPayloads = [];

  global.chrome = {
    bookmarks: {
      create(payload) {
        bookmarkPayloads.push(payload);
        return Promise.resolve(payload);
      },
    },
    tabs: {
      remove(tabId) {
        removedTabIds.push(tabId);
        return Promise.resolve();
      },
      get() {
        return Promise.reject(new Error("unexpected tabs.get"));
      },
    },
  };

  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 1,
    saveFolder: "bookmark-folder",
  });

  background.upsertTabState({
    id: 11,
    windowId: 1,
    windowType: "normal",
    url: "https://oldest.example",
    title: "Oldest",
    active: false,
  }, { lastActivatedAt: 1000 });
  background.upsertTabState({
    id: 12,
    windowId: 1,
    windowType: "normal",
    url: "https://middle.example",
    title: "Middle",
    active: false,
  }, { lastActivatedAt: 2000 });
  background.upsertTabState({
    id: 13,
    windowId: 1,
    windowType: "normal",
    url: "https://newest.example",
    title: "Newest",
    active: false,
  }, { lastActivatedAt: 3000 });

  const originalNow = Date.now;
  Date.now = () => 100000;

  try {
    await background.tabCleanUp({
      minIdleTimeMilliSecs: 1000,
      groupTitleMatcher: null,
      urlMatcher: /example/,
      requiresGroupTitle: false,
    });
  } finally {
    Date.now = originalNow;
    delete global.chrome;
  }

  assert.deepEqual(removedTabIds, [11, 12]);
  assert.deepEqual(
    bookmarkPayloads.map((payload) => payload.url),
    ["https://oldest.example", "https://middle.example"],
  );
  assert.equal(background.getTrackedTabStatesForTests().has(13), true);
  assert.equal(background.getTrackedTabStatesForTests().has(11), false);
});

test("tabCleanUp respects active, audible, pinned, and ignored exclusions", async () => {
  const removedTabIds = [];

  global.chrome = {
    bookmarks: {
      create() {
        return Promise.resolve();
      },
    },
    tabs: {
      remove(tabId) {
        removedTabIds.push(tabId);
        return Promise.resolve();
      },
      get() {
        return Promise.reject(new Error("unexpected tabs.get"));
      },
    },
  };

  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 0,
    parsedIgnoreRules: background.parseIgnoreRules("", "ignored\\.example"),
  });

  background.upsertTabState({
    id: 21,
    windowId: 1,
    url: "https://active.example",
    active: true,
  }, { lastActivatedAt: 1000 });
  background.upsertTabState({
    id: 22,
    windowId: 1,
    url: "https://audible.example",
    active: false,
    audible: true,
  }, { lastActivatedAt: 1000 });
  background.upsertTabState({
    id: 23,
    windowId: 1,
    url: "https://pinned.example",
    active: false,
    pinned: true,
  }, { lastActivatedAt: 1000 });
  background.upsertTabState({
    id: 24,
    windowId: 1,
    url: "https://ignored.example",
    active: false,
  }, { lastActivatedAt: 1000 });
  background.upsertTabState({
    id: 25,
    windowId: 1,
    url: "https://eligible.example",
    title: "Eligible",
    active: false,
  }, { lastActivatedAt: 1000 });

  const originalNow = Date.now;
  Date.now = () => 100000;

  try {
    await background.tabCleanUp({
      minIdleTimeMilliSecs: 1000,
      groupTitleMatcher: null,
      urlMatcher: /example/,
      requiresGroupTitle: false,
    });
  } finally {
    Date.now = originalNow;
    delete global.chrome;
  }

  assert.deepEqual(removedTabIds, [25]);
});

test("tabCleanUp can include active, audible, and pinned tabs when closeAllMatching is enabled", async () => {
  const removedTabIds = [];

  global.chrome = {
    bookmarks: {
      create() {
        return Promise.resolve();
      },
    },
    tabs: {
      remove(tabId) {
        removedTabIds.push(tabId);
        return Promise.resolve();
      },
      get() {
        return Promise.reject(new Error("unexpected tabs.get"));
      },
    },
  };

  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 0,
    closeAllMatching: true,
  });

  background.upsertTabState({
    id: 31,
    windowId: 1,
    url: "https://active.example",
    active: true,
  }, { lastActivatedAt: 1000 });
  background.upsertTabState({
    id: 32,
    windowId: 1,
    url: "https://audible.example",
    active: false,
    audible: true,
  }, { lastActivatedAt: 1100 });
  background.upsertTabState({
    id: 33,
    windowId: 1,
    url: "https://pinned.example",
    active: false,
    pinned: true,
  }, { lastActivatedAt: 1200 });

  const originalNow = Date.now;
  Date.now = () => 100000;

  try {
    await background.tabCleanUp({
      minIdleTimeMilliSecs: 1000,
      groupTitleMatcher: null,
      urlMatcher: /example/,
      requiresGroupTitle: false,
    });
  } finally {
    Date.now = originalNow;
    delete global.chrome;
  }

  assert.deepEqual(removedTabIds, [31, 32, 33]);
});

test("tabCleanUp removes stale tracked tabs when close fails because the tab is gone", async () => {
  const removedTabIds = [];

  global.chrome = {
    bookmarks: {
      create() {
        return Promise.resolve();
      },
    },
    tabs: {
      remove(tabId) {
        removedTabIds.push(tabId);
        return Promise.reject(new Error("close failed"));
      },
      get() {
        return Promise.reject(new Error("tab missing"));
      },
    },
  };

  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 0,
  });

  background.upsertTabState({
    id: 41,
    windowId: 1,
    url: "https://gone.example",
    active: false,
  }, { lastActivatedAt: 1000 });

  const originalNow = Date.now;
  Date.now = () => 100000;

  try {
    await background.tabCleanUp({
      minIdleTimeMilliSecs: 1000,
      groupTitleMatcher: null,
      urlMatcher: /gone/,
      requiresGroupTitle: false,
    });
  } finally {
    Date.now = originalNow;
    delete global.chrome;
  }

  assert.deepEqual(removedTabIds, [41]);
  assert.equal(background.getTrackedTabStatesForTests().has(41), false);
});

// Same format as the placeholder pages the Workspaces import writes.
function placeholderFor(url, title) {
  const escapeHtml = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[c]);
  const jsString = (s) => JSON.stringify(String(s)).replace(/</g, "\\u003c");
  const encodeData = (s) =>
    s.replace(/[%#]|[^\x20-\x7e]/gu, (c) => encodeURIComponent(c));
  const html =
    `<title>${escapeHtml(title)}</title><meta charset="utf-8">` +
    `<p><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>` +
    `<script>var u=${jsString(url)};function go(){if(document.visibilityState==="visible")location.replace(u)}` +
    `document.addEventListener("visibilitychange",go);go();</script>`;
  return "data:text/html," + encodeData(html);
}

function mockChrome(overrides = {}) {
  const calls = { removed: [], bookmarks: [], badges: [] };
  global.chrome = {
    action: {
      setBadgeText({ text }) { calls.badges.push(text); },
      setBadgeBackgroundColor() {},
      setTitle() {},
    },
    bookmarks: {
      create(payload) {
        calls.bookmarks.push(payload);
        return Promise.resolve(payload);
      },
    },
    tabs: {
      remove(tabId) {
        calls.removed.push(tabId);
        return Promise.resolve();
      },
      get() {
        return Promise.reject(new Error("unexpected tabs.get"));
      },
    },
    tabGroups: {
      get(groupId) {
        const titles = { 7: "Claude", 8: "Reading" };
        return groupId in titles
          ? Promise.resolve({ id: groupId, title: titles[groupId] })
          : Promise.reject(new Error("no group"));
      },
    },
    ...overrides,
  };
  return calls;
}

async function withNow(now, fn) {
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    return await fn();
  } finally {
    Date.now = originalNow;
    delete global.chrome;
  }
}

const ungroupedRule = (url, seconds = 1) => ({
  minIdleTimeMilliSecs: seconds * 1000,
  groupTitleMatcher: null,
  urlMatcher: url,
  requiresGroupTitle: true,
});

test("effectiveTabUrl unwraps Workspaces placeholders to the real URL", () => {
  const tricky = "https://example.com/a?q=100%25&x=</script>\"'#frag";
  assert.equal(
    background.effectiveTabUrl(placeholderFor(tricky, "Översikt 🚀 100% #1")),
    tricky,
  );
  assert.equal(
    background.effectiveTabUrl(placeholderFor("https://www.google.com/search?q=x", "x")),
    "https://www.google.com/search?q=x",
  );
});

test("effectiveTabUrl leaves other URLs alone", () => {
  const plainData = "data:text/html,<p>hello %zz</p>";
  const scripted = placeholderFor("javascript:alert(1)", "evil");

  assert.equal(background.effectiveTabUrl("https://example.com/"), "https://example.com/");
  assert.equal(background.effectiveTabUrl(plainData), plainData);
  assert.equal(background.effectiveTabUrl(scripted), scripted);
  assert.equal(background.effectiveTabUrl(undefined), "");
});

test("normalizeSaveFolder maps Firefox's built-in folders to Chrome ids", () => {
  assert.equal(background.normalizeSaveFolder("unfiled_____"), "2");
  assert.equal(background.normalizeSaveFolder("toolbar_____"), "1");
  assert.equal(background.normalizeSaveFolder("menu________"), "2");
  assert.equal(background.normalizeSaveFolder("123"), "123");
  assert.equal(background.normalizeSaveFolder(""), "");
});

test("buildTabState tracks the tab group, window type and real URL", () => {
  background.configureRuntimeForTests({ windowTypes: { 10: "normal", 20: "popup" } });

  const grouped = background.buildTabState({
    id: 1, windowId: 10, groupId: 7,
    url: placeholderFor("https://real.example/", "Real"),
  });
  assert.equal(grouped.groupId, 7);
  assert.equal(grouped.windowType, "normal");
  assert.equal(grouped.url, "https://real.example/");

  const popup = background.buildTabState({ id: 2, windowId: 20 });
  assert.equal(popup.windowType, "popup");
  assert.equal(popup.groupId, -1);
});

test("tabCleanUp leaves grouped tabs and popup windows alone when the rule targets ungrouped tabs", async () => {
  const calls = mockChrome();
  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 0,
    saveFolder: "",
    windowTypes: { 1: "normal", 2: "popup" },
  });

  background.upsertTabState({ id: 51, windowId: 1, url: "https://a.example", groupId: 7 }, { lastActivatedAt: 1000 });
  background.upsertTabState({ id: 52, windowId: 2, url: "https://b.example" }, { lastActivatedAt: 1000 });
  background.upsertTabState({ id: 53, windowId: 1, url: "https://c.example" }, { lastActivatedAt: 1000 });

  await withNow(100000, () => background.tabCleanUp(ungroupedRule(/example/)));

  assert.deepEqual(calls.removed, [53]);
});

test("tabCleanUp matches tab group titles and honours tab group ignore rules", async () => {
  const calls = mockChrome();
  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 0,
    saveFolder: "",
    parsedIgnoreRules: background.parseIgnoreRules("^Claude$", ""),
  });

  background.upsertTabState({ id: 61, windowId: 1, url: "https://a.example", groupId: 7 }, { lastActivatedAt: 1000 });
  background.upsertTabState({ id: 62, windowId: 1, url: "https://b.example", groupId: 8 }, { lastActivatedAt: 1000 });
  background.upsertTabState({ id: 63, windowId: 1, url: "https://c.example" }, { lastActivatedAt: 1000 });

  await withNow(100000, () =>
    background.tabCleanUp({
      minIdleTimeMilliSecs: 1000,
      groupTitleMatcher: /.*/,
      urlMatcher: /example/,
      requiresGroupTitle: true,
    }),
  );

  assert.deepEqual(calls.removed, [62]);
});

test("tabCleanUp bookmarks the real URL of a placeholder tab", async () => {
  const calls = mockChrome();
  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 0,
    saveFolder: "2",
  });

  background.upsertTabState({
    id: 71, windowId: 1, title: "Search",
    url: placeholderFor("https://www.google.com/search?q=chrome", "Search"),
  }, { lastActivatedAt: 1000 });

  await withNow(100000, () => background.tabCleanUp(ungroupedRule(/google\.com\/search/)));

  assert.deepEqual(calls.removed, [71]);
  assert.deepEqual(calls.bookmarks, [
    { title: "Search", url: "https://www.google.com/search?q=chrome", parentId: "2" },
  ]);
});

test("tabCleanUp keeps tabs open when their bookmark cannot be saved", async () => {
  const calls = mockChrome({
    bookmarks: {
      create() {
        return Promise.reject(new Error("Can't find parent bookmark for id."));
      },
    },
  });
  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 0,
    saveFolder: "unfiled_____",
  });

  background.upsertTabState({ id: 81, windowId: 1, url: "https://a.example" }, { lastActivatedAt: 1000 });
  background.upsertTabState({ id: 82, windowId: 1, url: "https://b.example" }, { lastActivatedAt: 2000 });

  await withNow(100000, () => background.tabCleanUp(ungroupedRule(/example/)));

  assert.deepEqual(calls.removed, []);
  assert.deepEqual(calls.badges, ["err"]);
  assert.equal(background.getTrackedTabStatesForTests().size, 2);
});

test("requestCleanupRun never overlaps passes and runs queued rules once", async () => {
  let releaseRemove;
  let inFlight = 0;
  let maxInFlight = 0;
  const removed = [];
  mockChrome({
    tabs: {
      async remove(tabId) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        removed.push(tabId);
        if (tabId === 91) {
          await new Promise((resolve) => { releaseRemove = resolve; });
        }
        inFlight--;
      },
      get() {
        return Promise.reject(new Error("unexpected tabs.get"));
      },
    },
  });
  background.configureRuntimeForTests({
    autostart: true,
    runtimeStateSeeded: true,
    closeThreshold: 0,
    saveFolder: "",
    parsedIntervalRules: [ungroupedRule(/one\.example/), ungroupedRule(/two\.example/)],
  });

  background.upsertTabState({ id: 91, windowId: 1, url: "https://one.example" }, { lastActivatedAt: 1000 });
  background.upsertTabState({ id: 92, windowId: 1, url: "https://two.example" }, { lastActivatedAt: 1000 });

  const originalNow = Date.now;
  Date.now = () => 100000;
  try {
    const first = background.requestCleanupRun(0);
    await new Promise((resolve) => setImmediate(resolve));
    const second = background.requestCleanupRun(1);
    const third = background.requestCleanupRun(1);
    await second;
    await third;
    assert.deepEqual(removed, [91]);
    releaseRemove();
    await first;
  } finally {
    Date.now = originalNow;
    delete global.chrome;
  }

  assert.deepEqual(removed, [91, 92]);
  assert.equal(maxInFlight, 1);
});

test("syncAlarms keeps alarms whose period is unchanged", async () => {
  const alarms = new Map([
    ["cleanup:0", { name: "cleanup:0", periodInMinutes: 60, scheduledTime: 111 }],
    ["cleanup:1", { name: "cleanup:1", periodInMinutes: 1 }],
    ["cleanup:2", { name: "cleanup:2", periodInMinutes: 5 }],
    ["reconcile", { name: "reconcile", periodInMinutes: 5, scheduledTime: 222 }],
  ]);
  const created = [];
  global.chrome = {
    alarms: {
      getAll: async () => Array.from(alarms.values()),
      clear: async (name) => alarms.delete(name),
      create: async (name, info) => {
        created.push(name);
        alarms.set(name, { name, ...info });
      },
    },
  };

  try {
    await background.syncAlarms(
      background.desiredAlarms(true, [
        ungroupedRule(/a/, 3600),
        ungroupedRule(/b/, 10),
      ]),
    );
    assert.deepEqual(created, ["cleanup:1"]);
    assert.equal(alarms.get("cleanup:0").scheduledTime, 111);
    assert.equal(alarms.get("reconcile").scheduledTime, 222);
    assert.equal(alarms.get("cleanup:1").periodInMinutes, 0.5);
    assert.equal(alarms.has("cleanup:2"), false);

    await background.syncAlarms(background.desiredAlarms(false, []));
    assert.equal(alarms.size, 0);
  } finally {
    delete global.chrome;
  }
});
