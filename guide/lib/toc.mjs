// The pages of the guide in reading order, each as its file from guide/ and its title.
// guide/lib/page.mjs reads PAGES for the previous and next links at the foot of every page, so
// the pages form one walk; tools/smoke-guide.mjs fails a page under guide/ that is not in it.

/** The step-by-step guide. */
export const STEPS = [
  { file: '01-doc-and-draw.html', title: 'A doc and a tracked draw' },
  { file: '02-computed-values.html', title: 'Values a kind computes' },
  { file: '03-source-hub-link.html', title: 'A source, a hub and a link' },
  { file: '04-waiting-for-data.html', title: 'Waiting for data' },
  { file: '05-two-tabs.html', title: 'Two tabs on one hub' },
  { file: '06-actions-and-jobs.html', title: 'Actions and their jobs' },
  { file: '07-refused-action.html', title: 'A refused action' },
  { file: '08-relations-and-derived.html', title: 'Relations and derived docs' },
  { file: '09-one-value-fails.html', title: 'One value fails, the rest draws' },
  { file: '10-acknowledge.html', title: 'Another person\'s change' },
  { file: '11-stage-save-flux.html', title: 'Editing: stage, save, and who is typing' },
  { file: '12-collection-rows.html', title: 'A collection and its rows' },
  { file: '13-tentative-rows.html', title: 'Adding a row before the hub answers' },
  { file: '14-reconnect-and-upgrade.html', title: 'Losing the connection, and a hub upgrade' },
  { file: '15-sessions.html', title: 'Sessions: one device, many tabs' },
  { file: '16-cache.html', title: 'Coming back: the cache' },
];

/** One page per feature area. */
export const FEATURES = [
  { file: 'features/reactive-state.html', title: 'Reactive state' },
  { file: 'features/data-model.html', title: 'Data model' },
  { file: 'features/graph-storage.html', title: 'Graph storage and schema' },
  { file: 'features/live-sync.html', title: 'Live sync' },
  { file: 'features/list-handling.html', title: 'List handling' },
  { file: 'features/transactions.html', title: 'Transactions, ordering and settling' },
  { file: 'features/errors.html', title: 'Errors and failure reporting' },
  { file: 'features/notifications.html', title: 'Notifications and collaboration' },
  { file: 'features/sessions-users.html', title: 'Sessions and users' },
  { file: 'features/authorization.html', title: 'Authorization' },
  { file: 'features/forms-fields.html', title: 'Forms and fields' },
  { file: 'features/ui-components.html', title: 'UI components' },
  { file: 'features/routing-and-pages.html', title: 'Routing and pages' },
  { file: 'features/no-build-platform.html', title: 'No-build platform' },
  { file: 'features/server-runtime.html', title: 'Server runtime' },
  { file: 'features/developer-tooling.html', title: 'Developer tooling' },
  { file: 'features/search.html', title: 'Search' },
  { file: 'features/styling.html', title: 'Styling, theming and motion' },
  { file: 'features/offline-client-cache.html', title: 'Offline and client cache' },
  { file: 'features/robustness.html', title: 'Robustness and correctness' },
  { file: 'features/more.html', title: 'More areas' },
];

/** Every page under guide/, in the order a reader walks them. */
export const PAGES = [
  { file: 'overview.html', title: 'What Gad is' },
  { file: 'stack.html', title: 'How the parts fit' },
  { file: 'layout.html', title: 'What is in the repository' },
  { file: 'quickstart.html', title: 'Quickstart' },
  { file: 'index.html', title: 'The guide, step by step' },
  ...STEPS,
  { file: 'features/index.html', title: 'Features' },
  ...FEATURES,
];
