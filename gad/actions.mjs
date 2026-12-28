// Runs a doc's action for its store (store.mjs): the job, the call to the source and the answer.
//
// @tt-about gad-doc
import { world, deep_freeze, until } from './engine.mjs';
import { ACTION_DEADLINE_MS, ERROR_CLASSES, gad_error, book_of, report_change, source_error } from './doc.mjs';
import { MAX_TIMER_MS } from './wire.mjs';

const { transaction } = world;

/** @typedef {import('./store.mjs').Store} Store */
/** @typedef {import('./doc.mjs').Doc} Doc */
/** @typedef {import('./doc.mjs').DocError} DocError */
/** @typedef {import('./doc.mjs').Job} Job */
/** @typedef {import('./doc.mjs').Method} Method */
/** @typedef {import('./doc.mjs').Version} Version */
/** @typedef {import('./doc.mjs').ActionOptions} ActionOptions */
/** @typedef {import('./doc.mjs').ErrorClass} ErrorClass */

// The number of each store's last job: job ids count per store.
/** @type {WeakMap<Store, number>} */
const last_job_numbers = new WeakMap();
// How many jobs have been sent. A queued job waits, so job ids do not say the order of sending.
let sends = 0;
// For an action error on a doc: the latest send number among the jobs that failed while it was kept,
// or, for one written outside `send`, the last send number when it was written.
/** @type {WeakMap<DocError, number>} */
const error_send_numbers = new WeakMap();

/**
 * Number the action error `doc` holds, written outside `send`: only a job sent
 * from now on clears it.
 * @param {Doc} doc
 */
export function number_action_error(doc) {
  error_send_numbers.set(world.withoutRecording(() => doc.error), sends);
}

/**
 * Whether an action's error may be written where a doc holds `error`: a read
 * error is never replaced, since the source alone clears that.
 * @param {DocError|null} error
 */
export function takes_action_error(error) {
  return error === null || error.from === 'action';
}

/**
 * Run action `name` on `doc` through the source's `method(doc, name, params,
 * {version})`, which resolves `{result, versions}` or throws (a dry run also
 * gets a `signal`, aborted at its deadline). `via` is another path of the
 * same shape for this one action; its answer did not come on the doc's
 * connection, so `settled` is told `{outside: true}`. `doc.action`, through
 * `Store.act`, is the way in; it has checked `can_act`. How the job settles:
 * gad-doc § Actions.
 * With `queue` it is sent once the doc's earlier queued actions settled and the
 * doc is not `cached`; without, at once.
 * @param {Store} store
 * @param {Doc} doc
 * @param {string} name
 * @param {ActionOptions & {params: Record<string, unknown>}} action
 * @returns {Promise<unknown>}
 */
export function run_action(store, doc, name, { params, kind, label = name, deadline = ACTION_DEADLINE_MS, staged, via, queue = false }) {
  if (typeof (via ?? store.source?.method) !== 'function') {
    return Promise.reject(new Error(`${doc.id}: the source has no method path for action ${name}`));
  }
  try {
    params = deep_freeze({ ...params });
  } catch (cause) {
    return Promise.reject(new TypeError(`${doc.id}: action ${name}: params: ${cause.message}`, { cause }));
  }
  if (params.dry_run === true) return dry_run(store, doc, name, params, { deadline, via });

  const book = book_of(doc);
  const number = (last_job_numbers.get(store) ?? 0) + 1;
  last_job_numbers.set(store, number);
  const id = String(number);
  const job = { kind: kind ?? (name === 'delete' ? 'delete' : 'update'), label, deadline: null };
  write_job(doc, id, job);

  return new Promise((resolve, reject) => {
    const run = () => new Promise((done) => {
      /** @type {(error: DocError|null, ok: boolean, result: unknown) => void} */
      const finish = (error, ok, result) => {
        if (ok) resolve(result); else reject(error);
        done();
      };
      send(store, doc, name, params, { id, job, deadline, staged, via, finish });
    });
    // `can_act` allowed the action when it was called; by its turn the confirmation may be lost.
    const run_confirmed = () => {
      if (!world.withoutRecording(() => doc.cached)) return run();
      return confirmation(doc).then(run, (thrown) => {
        // Reading the doc subscribes it again, and the source's `sub` can throw anything.
        const error = action_error(thrown, { context: `${doc.id}: action ${name}` });
        settle_job_on_doc(doc, { job_id: id, error, send_number: ++sends, staged });
        reject(error);
      });
    };
    if (queue) book.queue = book.queue.then(run_confirmed);
    else run();
  });
}

// Resolves once `doc` is not `cached`; rejects with an action error when the doc has a source
// error, `transient` too: a source writes it once it has given the read up, and may never ask
// again. Waiting holds the doc, so that it is resumed.
/**
 * @param {Doc} doc
 * @returns {Promise<boolean>}
 */
function confirmation(doc) {
  return until(() => {
    void doc.data;
    const { cached } = doc;
    const error = source_error(doc);
    if (cached && error !== null) {
      throw gad_error(error.class, error.why, 'action');
    }
    return !cached;
  });
}

// Send one queued job and settle it: `finish(error, ok, result)` once.
/**
 * @param {Store} store
 * @param {Doc} doc
 * @param {string} name
 * @param {Record<string, unknown>} params
 * @param {{id: string, job: Job, deadline: number, staged?: object, via?: Method,
 *   finish: (error: DocError|null, ok: boolean, result: unknown) => void}} options `id` is the job's id
 */
function send(store, doc, name, params, { id, job, deadline, staged, via, finish }) {
  const book = book_of(doc);
  const send_number = ++sends;
  const seconds = Math.round(deadline / 1000);
  const delay = Math.min(MAX_TIMER_MS, deadline);
  let answered = false;
  let settled = false;
  let result;
  let timer;

  /** @type {(error: DocError|null, ok: boolean) => void} */
  const settle = (error, ok) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    book.answered.delete(id);
    settle_job_on_doc(doc, { job_id: id, error, send_number, staged });
    finish(error, ok, result);
  };

  const due = Date.now() + deadline;
  const report_unseen = () => settle(gad_error('transient', `change not seen in ${seconds} s`, 'action'), true);
  let late = false;
  write_job(doc, id, { ...job, deadline: due });
  timer = setTimeout(() => {
    if (answered) return report_unseen();
    // Unanswered, the action may still run: the job stays and says so.
    late = true;
    write_job(doc, id, { ...job, deadline: due, late: true });
  }, delay);

  // A staged change carries the accepted version, so the source refuses it over an unseen one.
  const version = world.withoutRecording(() => (staged !== undefined && !doc.acknowledged ? doc.old_version : doc.version));
  call_method(store, doc, { name, params, options: { version }, via }).then((answer) => {
    if (settled) return;
    answered = true;
    // A late answer's change gets a wait of its own before it reports as unseen.
    if (late) timer = setTimeout(report_unseen, delay);
    result = answer?.result;
    const versions = Array.isArray(answer?.versions) ? answer.versions : null;
    if (versions) {
      store.answer_versions(versions);
      if (versions.length === 0) return settle(null, true);
    }
    settle_job_when_shown(store, doc, { job_id: id, versions: versions ?? [], via, succeed: () => settle(null, true) });
  }).catch((thrown) => settle(action_error(thrown, { context: `${doc.id}: action ${name}` }), false));
}

/**
 * @param {Doc} doc
 * @param {{job_id: string, error: DocError|null, send_number: number, staged?: object}} settled_job
 */
function settle_job_on_doc(doc, { job_id, error, send_number, staged }) {
  transaction(() => {
    write_job(doc, job_id, undefined);
    const error_send_number = error_send_numbers.get(doc.error) ?? 0;
    if (error) {
      if (takes_action_error(doc.error)) {
        const latest = Math.max(send_number, error_send_number);
        doc.error = error;
        // A write with equal content keeps the old object, so the number goes on the one the doc holds.
        error_send_numbers.set(world.withoutRecording(() => doc.error), latest);
      }
    } else {
      // Only a job sent after the failed one clears its error.
      if (doc.error?.from === 'action' && send_number > error_send_number) doc.error = null;
      if (staged !== undefined && doc.doc_new === staged) doc.doc_new = undefined;
    }
  });
}

// Call `succeed` now if the doc shows the answered action's effect, else once it does
// (gad-doc § Actions). `store.source` may be absent: the action then went by `via`.
/**
 * @param {Store} store
 * @param {Doc} doc
 * @param {{job_id: string, versions: Version[], via?: Method, succeed: () => void}} answered_job
 */
function settle_job_when_shown(store, doc, { job_id, versions, via, succeed }) {
  const book = book_of(doc);
  const shows = () => store.source?.settled?.(doc, versions, { outside: via !== undefined });
  const verdict = shows();
  if (verdict === true) return succeed();
  if (verdict === false) {
    book.answered.set(job_id, () => { if (shows()) succeed(); });
    return;
  }
  book.answered.set(job_id, succeed);
  // Ask for the doc's next version, through the source's `read` when it has one.
  store.source?.read?.(doc);
}

/**
 * @param {Store} store
 * @param {Doc} doc
 * @param {{name: string, params: Record<string, unknown>, options: Parameters<Method>[3], via?: Method}} action
 * @returns {ReturnType<Method>}
 */
function call_method(store, doc, { name, params, options, via }) {
  return call(() => (via ? via(doc, name, params, options) : store.source.method(doc, name, params, options)));
}

// A dry run changes nothing: no job, no queue, and its body is its caller's.
/**
 * @param {Store} store
 * @param {Doc} doc
 * @param {string} name
 * @param {Record<string, unknown>} params
 * @param {{deadline: number, via?: Method}} options
 * @returns {Promise<unknown>}
 */
function dry_run(store, doc, name, params, { deadline, via }) {
  const abort = new AbortController();
  let timer;
  /** @type {Promise<never>} */
  const deadline_rejection = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // Reject before aborting so the deadline wins if the method also rejects.
      reject(gad_error('transient', `no answer in ${Math.round(deadline / 1000)} s`, 'action'));
      abort.abort();
    }, Math.min(MAX_TIMER_MS, deadline));
  });

  const version = world.withoutRecording(() => doc.version);
  const answer = call_method(store, doc, { name, params, options: { version, signal: abort.signal }, via });
  return Promise.race([answer, deadline_rejection]).then(
    (reply) => reply?.result,
    (thrown) => { throw action_error(thrown, { context: `${doc.id}: action ${name}` }); },
  ).finally(() => clearTimeout(timer));
}

// Call `fn`, turning a synchronous throw into a rejection.
/**
 * @template T
 * @param {() => T|Promise<T>} fn
 * @returns {Promise<T>}
 */
function call(fn) {
  try { return Promise.resolve(fn()); } catch (thrown) { return Promise.reject(thrown); }
}

// An action's failure as the doc's action error: its own class when it names one, else internal.
// The DocError drops the stack and cause, so an unclassed or unreadable value is logged.
/**
 * @param {unknown} thrown
 * @param {{context: string}} at the doc and action, for the log
 * @returns {DocError}
 */
function action_error(thrown, { context }) {
  try {
    const named = /** @type {{class?: unknown, why?: unknown, message?: unknown}} */ (thrown);
    if (thrown !== null && typeof thrown === 'object' && /** @type {readonly unknown[]} */ (ERROR_CLASSES).includes(named.class)) {
      const error_class = /** @type {ErrorClass} */ (named.class);
      const why = typeof named.why === 'string' ? named.why : '';
      const message = typeof named.message === 'string' ? named.message : '';
      return gad_error(error_class, why || message || error_class, 'action');
    }
    console.error('gad: %s failed:', context, thrown);
    return gad_error('internal', String(thrown instanceof Error ? thrown.message : thrown), 'action');
  } catch (cause) {
    console.error('gad: %s failed with a value that cannot be read:', context, cause);
    // Reading a thrown value can throw too (no string conversion); `send` must still settle its job.
    return gad_error('internal', 'the method failed with a value that cannot be read', 'action');
  }
}

// Add, replace or (with `undefined`) remove job `id` in `doc.jobs`.
/**
 * @param {Doc} doc
 * @param {string} id
 * @param {Job|undefined} job
 */
function write_job(doc, id, job) {
  transaction(() => {
    const jobs = { ...world.withoutRecording(() => doc.jobs) };
    if (job === undefined) delete jobs[id];
    else jobs[id] = Object.freeze(job);
    doc.jobs = Object.freeze(jobs);
    report_change(doc);
  });
}
